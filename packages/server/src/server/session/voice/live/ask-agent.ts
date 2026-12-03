import { randomUUID } from "node:crypto";
import type pino from "pino";
import type { AgentManager, AgentManagerEvent } from "../../../agent/agent-manager.js";
import { projectedMessageIds } from "../../../agent/agent-messages/envelope.js";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import { isVoiceMirrorItem } from "../../../agent/voice-mirror.js";

/** The agent is judged finished only after it stays without a run this long. */
export const IDLE_CONFIRM_MS = 400;
/** A question that never gets an answer stops waiting after this long. */
export const ASK_AGENT_TIMEOUT_MS = 30 * 60_000;
const DELIVERY_LOOKBACK_ROWS = 40;
/** Rows read back to find the agent's reply after the question. */
const REPLY_LOOKBACK_ROWS = 400;

/**
 * The question goes to the agent as a plain prompt, so the chat shows it as the user's and the
 * pending voice conversation rides it as hidden context (AgentManager attaches it at run start
 * and steer admission; labelled envelope prompts cannot carry it).
 */
export function formatAskAgentPrompt(question: string): string {
  return `Asked by voice: ${question.trim()}\n\n(Your reply is read aloud by Paseo's voice assistant, so lead with the answer.)`;
}

export type AskAgentManager = Pick<
  AgentManager,
  "subscribe" | "hasInFlightRun" | "getLastAssistantMessage" | "fetchTimeline"
>;

export interface AskAgentDeps {
  agentManager: AskAgentManager;
  /** Sends the prompt in steer mode: it joins a running turn or waits for it, never cancels it. */
  dispatchPrompt(input: { agentId: string; prompt: string; messageId: string }): Promise<unknown>;
  logger: pino.Logger;
}

export type AskOutcome =
  | { kind: "reply"; text: string }
  | { kind: "error"; message: string }
  | { kind: "cancelled" };

/**
 * One question to the real agent: dispatch it, notice when the agent has taken it up, and
 * settle when the agent has no run in flight again. The reply is its last (non-voice) message.
 */
export class AskAgentRun {
  readonly messageId = randomUUID();
  readonly result: Promise<AskOutcome>;

  private readonly resolveResult: (outcome: AskOutcome) => void;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private dispatched = false;
  private delivered = false;
  private permissionNotified = false;
  private settled = false;

  constructor(
    private readonly deps: AskAgentDeps,
    private readonly input: {
      agentId: string;
      question: string;
      /** The agent stopped to ask the user for approval; the answer is still coming. */
      onNeedsPermission: (what: string) => void;
    },
  ) {
    const { promise, resolve } = Promise.withResolvers<AskOutcome>();
    this.result = promise;
    this.resolveResult = resolve;
    void this.run();
  }

  cancel(): void {
    this.settle({ kind: "cancelled" });
  }

  private async run(): Promise<void> {
    const { agentManager, logger } = this.deps;
    const { agentId, question } = this.input;
    this.unsubscribe = agentManager.subscribe((event) => this.onEvent(event), {
      agentId,
      replayState: false,
    });
    this.deadline = setTimeout(
      () => this.settle({ kind: "error", message: "The agent did not answer in time." }),
      ASK_AGENT_TIMEOUT_MS,
    );
    try {
      await this.deps.dispatchPrompt({
        agentId,
        prompt: formatAskAgentPrompt(question),
        messageId: this.messageId,
      });
      if (this.settled) return;
      this.dispatched = true;
      if (!this.delivered && (await this.timelineHasPrompt())) this.delivered = true;
      this.checkIdle();
    } catch (error) {
      logger.warn({ err: error, agentId }, "live_voice.ask_agent.dispatch_failed");
      this.settle({
        kind: "error",
        message: `Could not send the question to the agent: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  private matchesPrompt(item: AgentTimelineItem): boolean {
    return projectedMessageIds(item).includes(this.messageId);
  }

  private async timelineHasPrompt(): Promise<boolean> {
    try {
      const tail = await this.deps.agentManager.fetchTimeline(this.input.agentId, {
        direction: "tail",
        limit: DELIVERY_LOOKBACK_ROWS,
      });
      return tail.rows.some((row) => this.matchesPrompt(row.item));
    } catch {
      return false;
    }
  }

  private onEvent(event: AgentManagerEvent): void {
    if (this.settled) return;
    if (event.type === "agent_stream") {
      const stream = event.event;
      if (stream.type === "timeline" && this.matchesPrompt(stream.item)) this.delivered = true;
      if (stream.type === "permission_requested") this.notifyPermission(stream.request);
    }
    if (event.type === "agent_state" || event.type === "agent_stream") this.checkIdle();
  }

  private notifyPermission(request: { name: string; title?: string }): void {
    if (this.permissionNotified || !this.delivered) return;
    this.permissionNotified = true;
    this.input.onNeedsPermission(request.title?.trim() || request.name);
  }

  private checkIdle(): void {
    if (this.settled || !this.dispatched || !this.delivered) return;
    if (this.deps.agentManager.hasInFlightRun(this.input.agentId)) {
      clearTimeout(this.idleTimer ?? undefined);
      this.idleTimer = null;
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.deps.agentManager.hasInFlightRun(this.input.agentId)) return;
      void this.finishWithReply();
    }, IDLE_CONFIRM_MS);
  }

  private async finishWithReply(): Promise<void> {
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
   * The agent's own last message after the question, so a turn that failed or wrote nothing never
   * passes off an older message as the answer. Without the question in the window (a very long
   * turn), its last message.
   */
  private async readReply(): Promise<string> {
    const tail = await this.deps.agentManager.fetchTimeline(this.input.agentId, {
      direction: "tail",
      limit: REPLY_LOOKBACK_ROWS,
    });
    const promptIndex = tail.rows.findLastIndex((row) => this.matchesPrompt(row.item));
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

  private settle(outcome: AskOutcome): void {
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
