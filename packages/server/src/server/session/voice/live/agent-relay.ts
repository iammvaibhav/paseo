import { randomUUID } from "node:crypto";
import type pino from "pino";
import type { AgentManager, AgentManagerEvent } from "../../../agent/agent-manager.js";
import { projectedMessageIds } from "../../../agent/agent-messages/envelope.js";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import { isVoiceMirrorItem } from "../../../agent/voice-mirror.js";

/** The agent is judged finished only after it stays without a run this long. */
export const IDLE_CONFIRM_MS = 400;
/** A batch whose reply never comes stops waiting this long after its last message. */
export const RELAY_REPLY_TIMEOUT_MS = 30 * 60_000;
const DELIVERY_LOOKBACK_ROWS = 40;
/** Rows read back to find the agent's reply after the relayed prompts. */
const REPLY_LOOKBACK_ROWS = 400;

/**
 * What goes to the agent by voice: a question (ask_agent), something the user wants it to know
 * (tell_agent), or in relay mode the user's own words.
 */
export interface VoiceRelay {
  kind: "ask" | "tell" | "relay";
  text: string;
}

/**
 * A relay goes to the agent as a plain prompt, so the chat shows it as the user's and the pending
 * voice conversation rides it as hidden context (AgentManager attaches it at run start and steer
 * admission; labelled envelope prompts cannot carry it). Assistant-mode prefixes say whether the
 * user asked or told; relay mode sends the user's words untouched.
 */
export function formatVoiceRelayPrompt(relay: VoiceRelay): string {
  const text = relay.text.trim();
  switch (relay.kind) {
    case "relay":
      return text;
    case "tell":
      return `Said by voice: ${text}\n\n(Your reply is read aloud by Paseo's voice assistant, so keep it short.)`;
    case "ask":
      return `Asked by voice: ${text}\n\n(Your reply is read aloud by Paseo's voice assistant, so lead with the answer.)`;
  }
}

/** How a relay reached the agent: into its running turn, as a new turn, or queued behind it. */
export type RelayDelivery = "steered" | "started" | "queued";

export type RelayAgentManager = Pick<
  AgentManager,
  "subscribe" | "hasInFlightRun" | "getLastAssistantMessage" | "fetchTimeline"
>;

export interface AgentRelayDeps {
  agentManager: RelayAgentManager;
  /** Sends the prompt the way a steer does: it joins a running turn or waits for it, never cancels it. */
  dispatchPrompt(input: {
    agentId: string;
    prompt: string;
    messageId: string;
  }): Promise<RelayDelivery>;
  logger: pino.Logger;
}

export type RelayOutcome =
  | { kind: "reply"; text: string }
  | { kind: "error"; message: string }
  | { kind: "cancelled" };

/**
 * Everything said to the agent by voice until it replies. Each message goes out at once, steering
 * into the agent's running turn, so nothing waits behind an earlier message. The batch settles when
 * every message has reached the agent and it has no run in flight; the reply is the agent's own
 * last message after the last of them.
 */
export class AgentRelayBatch {
  readonly result: Promise<RelayOutcome>;

  private readonly resolveResult: (outcome: RelayOutcome) => void;
  private readonly messageIds = new Set<string>();
  private readonly deliveredIds = new Set<string>();
  private dispatching = 0;
  private unsubscribe: (() => void) | null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private permissionNotified = false;
  private finishing = false;
  private settled = false;

  constructor(
    private readonly deps: AgentRelayDeps,
    private readonly input: {
      agentId: string;
      /** The agent stopped to ask the user for approval; its reply is still coming. */
      onNeedsPermission: (what: string) => void;
    },
  ) {
    const { promise, resolve } = Promise.withResolvers<RelayOutcome>();
    this.result = promise;
    this.resolveResult = resolve;
    // Subscribed before the first dispatch, so no delivery event can slip past.
    this.unsubscribe = deps.agentManager.subscribe((event) => this.onEvent(event), {
      agentId: input.agentId,
      replayState: false,
    });
  }

  /** The batch still takes messages: the agent's reply is not being read yet. */
  get accepting(): boolean {
    return !this.finishing && !this.settled;
  }

  /** Sends one message now. Throws when it could not be sent; the batch carries on without it. */
  async send(relay: VoiceRelay): Promise<RelayDelivery> {
    if (!this.accepting) throw new Error("The agent's reply to this batch is already in");
    const { agentId } = this.input;
    const messageId = randomUUID();
    this.messageIds.add(messageId);
    this.dispatching += 1;
    this.armDeadline();
    try {
      const delivery = await this.deps.dispatchPrompt({
        agentId,
        prompt: formatVoiceRelayPrompt(relay),
        messageId,
      });
      if (!this.deliveredIds.has(messageId) && (await this.timelineHas(messageId))) {
        this.deliveredIds.add(messageId);
      }
      return delivery;
    } catch (error) {
      this.messageIds.delete(messageId);
      this.deps.logger.warn({ err: error, agentId }, "live_voice.relay.dispatch_failed");
      throw error;
    } finally {
      this.dispatching -= 1;
      if (this.messageIds.size === 0 && this.dispatching === 0) this.settle({ kind: "cancelled" });
      else this.checkIdle();
    }
  }

  cancel(): void {
    this.settle({ kind: "cancelled" });
  }

  private armDeadline(): void {
    clearTimeout(this.deadline ?? undefined);
    this.deadline = setTimeout(
      () => this.settle({ kind: "error", message: "The agent did not reply in time." }),
      RELAY_REPLY_TIMEOUT_MS,
    );
  }

  private isRelayPrompt(item: AgentTimelineItem): boolean {
    return projectedMessageIds(item).some((id) => this.messageIds.has(id));
  }

  private async timelineHas(messageId: string): Promise<boolean> {
    try {
      const tail = await this.deps.agentManager.fetchTimeline(this.input.agentId, {
        direction: "tail",
        limit: DELIVERY_LOOKBACK_ROWS,
      });
      return tail.rows.some((row) => projectedMessageIds(row.item).includes(messageId));
    } catch {
      return false;
    }
  }

  private onEvent(event: AgentManagerEvent): void {
    if (this.settled) return;
    if (event.type === "agent_stream") {
      const stream = event.event;
      if (stream.type === "timeline") {
        for (const id of projectedMessageIds(stream.item)) {
          if (this.messageIds.has(id)) this.deliveredIds.add(id);
        }
      }
      if (stream.type === "permission_requested") this.notifyPermission(stream.request);
    }
    if (event.type === "agent_state" || event.type === "agent_stream") this.checkIdle();
  }

  private notifyPermission(request: { name: string; title?: string }): void {
    if (this.permissionNotified || this.deliveredIds.size === 0) return;
    this.permissionNotified = true;
    this.input.onNeedsPermission(request.title?.trim() || request.name);
  }

  private isWaitingForAgent(): boolean {
    return (
      this.dispatching > 0 ||
      this.messageIds.size === 0 ||
      this.deliveredIds.size < this.messageIds.size ||
      this.deps.agentManager.hasInFlightRun(this.input.agentId)
    );
  }

  private checkIdle(): void {
    if (!this.accepting) return;
    if (this.isWaitingForAgent()) {
      clearTimeout(this.idleTimer ?? undefined);
      this.idleTimer = null;
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.accepting || this.isWaitingForAgent()) return;
      void this.finishWithReply();
    }, IDLE_CONFIRM_MS);
  }

  private async finishWithReply(): Promise<void> {
    this.finishing = true;
    try {
      this.settle({ kind: "reply", text: await this.readReply() });
    } catch (error) {
      this.settle({
        kind: "error",
        message: `Could not read the agent's reply: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /**
   * The agent's own last message after the last relayed prompt, so a turn that failed or wrote
   * nothing never passes off an older message as the reply. Without the prompts in the window (a
   * very long turn), its last message.
   */
  private async readReply(): Promise<string> {
    const tail = await this.deps.agentManager.fetchTimeline(this.input.agentId, {
      direction: "tail",
      limit: REPLY_LOOKBACK_ROWS,
    });
    const promptIndex = tail.rows.findLastIndex((row) => this.isRelayPrompt(row.item));
    if (promptIndex === -1) {
      const last = await this.deps.agentManager.getLastAssistantMessage(this.input.agentId);
      return last?.trim() || "The agent finished without a text reply.";
    }
    const after = tail.rows.slice(promptIndex + 1).map((row) => row.item);
    const reply = after.findLast(
      (item) => item.type === "assistant_message" && !isVoiceMirrorItem(item) && item.text.trim(),
    );
    if (reply?.type === "assistant_message") {
      // The manager's read joins the reply's streamed chunks across any voice rows between them.
      const joined = await this.deps.agentManager.getLastAssistantMessage(this.input.agentId);
      return joined?.trim() || reply.text.trim();
    }
    const error = after.findLast((item) => item.type === "error");
    if (error?.type === "error") return `The agent's turn ended with an error: ${error.message}`;
    return "The agent finished without a text reply.";
  }

  private settle(outcome: RelayOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    clearTimeout(this.idleTimer ?? undefined);
    clearTimeout(this.deadline ?? undefined);
    this.idleTimer = null;
    this.deadline = null;
    this.resolveResult(outcome);
  }
}
