import { randomUUID } from "node:crypto";
import type pino from "pino";
import type { AgentManager, AgentManagerEvent } from "../../../agent/agent-manager.js";
import {
  isNotificationOnlyPrompt,
  projectedMessageIds,
} from "../../../agent/agent-messages/envelope.js";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import { isVoiceMirrorItem } from "../../../agent/voice-mirror.js";

/** The agent is judged finished only after it stays without a run this long. */
export const IDLE_CONFIRM_MS = 400;
/** A batch whose reply never comes stops waiting this long after its last message. */
export const RELAY_REPLY_TIMEOUT_MS = 30 * 60_000;
export const REPLY_MAX_CHARS = 6_000;
const DELIVERY_LOOKBACK_ROWS = 40;
/** Rows read back to find the agent's reply after the relayed prompts. */
const REPLY_LOOKBACK_ROWS = 400;

/** While the agent works on, the user hears about it after this long, and then this often. */
export const UPDATE_DELAYS_MS = [30_000, 120_000, 300_000] as const;
/** A finished text is told after this pause; one that ends the turn goes out as its reply then. */
export const TEXT_SETTLE_MS = 700;
/** A text this short, with the agent working on, is mostly "I'm on it" and no answer yet. */
const SHORT_TEXT_CHARS = 200;
/** Updates that only say "still working" are given this many times; later ones need news. */
const MAX_EMPTY_UPDATES = 2;

/** One request the voice model sent to the agent. */
export interface VoiceTask {
  /** Counts up through the call, so an answer can say which request it belongs to. */
  id: number;
  request: string;
}

/**
 * A task goes to the agent as a plain prompt, so the chat shows it as the user's and the pending
 * voice conversation rides it as hidden context (AgentManager attaches it at run start and steer
 * admission; labelled envelope prompts cannot carry it).
 */
export function formatVoiceTaskPrompt(task: VoiceTask): string {
  return `Said by voice: ${task.request.trim()}\n\n(Your reply is read aloud by Paseo's voice assistant, so lead with the answer, keep it short and do not say that you are starting. If you are in the middle of other work, answer this first.)`;
}

/** The agent moved on to a step of its own: a thought or a tool call. */
function isStep(item: AgentTimelineItem): boolean {
  return item.type === "tool_call" || item.type === "reasoning";
}

/** A step that is only waiting, for a subagent or a job in the background. */
function isWaiting(item: AgentTimelineItem): boolean {
  return item.type === "tool_call" && /(^|_)wait(_|$)/.test(item.name);
}

/** A prompt somebody sent, not a background agent of this one reporting that it is done. */
function isPromptFromOutside(item: AgentTimelineItem): boolean {
  return (
    item.type === "user_message" && !isVoiceMirrorItem(item) && !isNotificationOnlyPrompt(item.text)
  );
}

/** Several messages as one text; when it is too long, the oldest go first. */
function joinMessages(messages: readonly AgentMessage[]): string {
  let text = messages.at(-1)!.text;
  for (const message of messages.slice(0, -1).toReversed()) {
    if (message.text.length + text.length + 2 > REPLY_MAX_CHARS) break;
    text = `${message.text}\n\n${text}`;
  }
  return text.length <= REPLY_MAX_CHARS ? text : `${text.slice(0, REPLY_MAX_CHARS)}…`;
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
  /** What the agent wrote since the last update; `tasks` are the ones it answers. */
  | { kind: "reply"; text: string; tasks: VoiceTask[] }
  | { kind: "error"; message: string; tasks: VoiceTask[] }
  /** The agent finished and the updates already told the user everything. */
  | { kind: "told" }
  | { kind: "cancelled" };

interface OpenTask extends VoiceTask {
  messageId: string;
  delivered: boolean;
}

interface AgentMessage {
  seq: number;
  text: string;
  /** Something came after it, so the agent will not add to it. */
  finished: boolean;
}

/**
 * Everything sent to the agent by voice until it replies. Each task goes out at once, steering
 * into the agent's running turn, so nothing waits behind an earlier one. The batch settles when
 * every task has reached the agent and it has no run in flight; the reply is everything the agent
 * wrote after the first of them, so an answer in the middle of a long turn is not lost behind the
 * last message. What it writes while it works on goes out earlier, as an update.
 */
export class AgentRelayBatch {
  readonly result: Promise<RelayOutcome>;

  private readonly resolveResult: (outcome: RelayOutcome) => void;
  private readonly open: OpenTask[] = [];
  private dispatching = 0;
  private unsubscribe: (() => void) | null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private updateTimer: ReturnType<typeof setTimeout> | undefined;
  private newsTimer: ReturnType<typeof setTimeout> | undefined;
  /** Messages the provider said are complete. */
  private readonly endedMessages = new Set<string>();
  private updatesDue = 0;
  private emptyUpdates = 0;
  /** What the user heard since the last task: nothing, a short line, or an answer. */
  private told: "nothing" | "line" | "answer" = "nothing";
  /** The user was told what the agent wrote up to this row. */
  private toldThroughSeq = 0;
  private lastTold: string | null = null;
  private permissionNotified = false;
  private finishing = false;
  private settled = false;

  constructor(
    private readonly deps: AgentRelayDeps,
    private readonly input: {
      agentId: string;
      /** The agent stopped to ask the user for approval; its reply is still coming. */
      onNeedsPermission: (what: string) => void;
      /** The agent works on: what it wrote since the last update, or null when there is nothing. */
      onUpdate: (text: string | null, tasks: VoiceTask[]) => void;
      /** `isOwed` may have changed. */
      onOwedChange: () => void;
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

  /** The agent this batch talks to. */
  get agentId(): string {
    return this.input.agentId;
  }

  /** The batch still takes messages: the agent's reply is not being read yet. */
  get accepting(): boolean {
    return !this.finishing && !this.settled;
  }

  /**
   * The user still waits for an answer. The turn can go on long after it, for a subagent or a
   * background job, and then nothing is owed.
   */
  get isOwed(): boolean {
    return !this.settled && this.told === "nothing";
  }

  /** The last row the user has heard of. */
  get lastSeq(): number {
    return this.toldThroughSeq;
  }

  /** The tasks sent, oldest first. */
  get tasks(): VoiceTask[] {
    return this.open.map(({ id, request }) => ({ id, request }));
  }

  /** Sends one task now. Throws when it could not be sent; the batch carries on without it. */
  async send(task: VoiceTask): Promise<RelayDelivery> {
    if (!this.accepting) throw new Error("The agent's reply to this batch is already in");
    const { agentId } = this.input;
    const sent: OpenTask = { ...task, messageId: randomUUID(), delivered: false };
    this.open.push(sent);
    this.dispatching += 1;
    this.setTold("nothing");
    this.armDeadline();
    try {
      const delivery = await this.deps.dispatchPrompt({
        agentId,
        prompt: formatVoiceTaskPrompt(task),
        messageId: sent.messageId,
      });
      if (!sent.delivered && (await this.timelineHas(sent.messageId))) sent.delivered = true;
      this.updatesDue = 0;
      this.emptyUpdates = 0;
      this.armUpdate();
      return delivery;
    } catch (error) {
      this.open.splice(this.open.indexOf(sent), 1);
      this.deps.logger.warn({ err: error, agentId }, "live_voice.relay.dispatch_failed");
      throw error;
    } finally {
      this.dispatching -= 1;
      if (this.open.length === 0 && this.dispatching === 0) this.settle({ kind: "cancelled" });
      else this.checkIdle();
    }
  }

  cancel(): void {
    this.settle({ kind: "cancelled" });
  }

  private armDeadline(): void {
    clearTimeout(this.deadline ?? undefined);
    this.deadline = setTimeout(
      () =>
        this.settle({
          kind: "error",
          message: "The agent did not reply in time.",
          tasks: this.tasks,
        }),
      RELAY_REPLY_TIMEOUT_MS,
    );
  }

  private isTaskPrompt(item: AgentTimelineItem): boolean {
    const ids = projectedMessageIds(item);
    return this.open.some((task) => ids.includes(task.messageId));
  }

  // ---- updates while the agent works on ---------------------------------------------------

  private armUpdate(): void {
    clearTimeout(this.updateTimer);
    if (this.settled) return;
    const delay = UPDATE_DELAYS_MS[Math.min(this.updatesDue, UPDATE_DELAYS_MS.length - 1)]!;
    this.updateTimer = setTimeout(() => {
      this.updatesDue += 1;
      this.armUpdate();
      void this.update(true);
    }, delay);
  }

  private setTold(told: "nothing" | "line" | "answer"): void {
    const wasOwed = this.isOwed;
    this.told = told;
    if (this.isOwed !== wasOwed) this.input.onOwedChange();
  }

  /** A text is complete. The agent need not take another step: it can wait for a subagent. */
  private armNews(): void {
    this.newsTimer ??= setTimeout(() => {
      this.newsTimer = undefined;
      void this.update(false);
    }, TEXT_SETTLE_MS);
  }

  /** Tells the user what the agent wrote since the last time; `due` also when that is nothing. */
  private async update(due: boolean): Promise<void> {
    if (!this.accepting || this.open.length === 0) return;
    const messages = await this.readMessages().catch(() => null);
    if (!messages || !this.accepting) return;
    const news = messages.written.filter((message) => message.finished);
    if (news.length > 0) {
      const last = news.at(-1)!;
      const text = joinMessages(news);
      this.toldThroughSeq = last.seq;
      this.lastTold = last.text;
      this.setTold(text.length < SHORT_TEXT_CHARS ? "line" : "answer");
      this.input.onUpdate(text, this.tasks);
      return;
    }
    if (!this.isOwed) return;
    // While the agent waits for an approval the user already knows why nothing comes.
    if (!due || this.permissionNotified || this.emptyUpdates >= MAX_EMPTY_UPDATES) return;
    this.emptyUpdates += 1;
    this.input.onUpdate(null, this.tasks);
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
        const ids = projectedMessageIds(stream.item);
        for (const task of this.open) {
          if (ids.includes(task.messageId)) task.delivered = true;
        }
        // The agent went on to its next step, so the message before it is complete.
        if (isStep(stream.item)) {
          this.armNews();
          if (this.told === "line" && !isWaiting(stream.item)) this.setTold("nothing");
        }
      }
      if (stream.type === "permission_requested") this.notifyPermission(stream.request);
    }
    if (event.type === "assistant_message_ended" && event.isComplete) {
      this.endedMessages.add(event.messageId);
      this.armNews();
    }
    if (event.type === "agent_state" || event.type === "agent_stream") this.checkIdle();
  }

  private notifyPermission(request: { name: string; title?: string }): void {
    if (this.permissionNotified || !this.open.some((task) => task.delivered)) return;
    this.permissionNotified = true;
    this.input.onNeedsPermission(request.title?.trim() || request.name);
  }

  private isWaitingForAgent(): boolean {
    return (
      this.dispatching > 0 ||
      this.open.length === 0 ||
      this.open.some((task) => !task.delivered) ||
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
      this.settle(await this.readOutcome());
    } catch (error) {
      this.settle({
        kind: "error",
        message: `Could not read the agent's reply: ${error instanceof Error ? error.message : String(error)}`,
        tasks: this.tasks,
      });
    }
  }

  /**
   * What the agent wrote after the first open task, and the error that ended its turn. Without the
   * prompts in the window (a very long turn), its last message.
   */
  private async readMessages(): Promise<{ written: AgentMessage[]; error: string | null }> {
    const tail = await this.deps.agentManager.fetchTimeline(this.input.agentId, {
      direction: "tail",
      limit: REPLY_LOOKBACK_ROWS,
    });
    const promptIndex = tail.rows.findIndex((row) => this.isTaskPrompt(row.item));
    if (promptIndex === -1) {
      const last = await this.deps.agentManager.getLastAssistantMessage(this.input.agentId);
      const text = last?.trim();
      const seq = tail.rows.at(-1)?.seq ?? 0;
      const written =
        text && text !== this.lastTold
          ? [{ seq, text, finished: this.endedMessages.size > 0 }]
          : [];
      return { written, error: null };
    }
    const after = tail.rows.slice(promptIndex + 1).filter((row) => !isVoiceMirrorItem(row.item));
    const written: AgentMessage[] = [];
    let error: string | null = null;
    for (const [index, { item, seq }] of after.entries()) {
      if (item.type === "error") error = item.message;
      if (item.type !== "assistant_message") continue;
      error = null;
      const text = item.text.trim();
      const told = seq <= this.toldThroughSeq;
      const hasEnded = item.messageId !== undefined && this.endedMessages.has(item.messageId);
      if (text && !told) {
        written.push({ seq, text, finished: hasEnded || index < after.length - 1 });
      }
    }
    return { written, error };
  }

  /** Never an older message as the reply: a turn that failed or wrote nothing says so. */
  private async readOutcome(): Promise<RelayOutcome> {
    const { written, error } = await this.readMessages();
    this.toldThroughSeq = Math.max(this.toldThroughSeq, written.at(-1)?.seq ?? 0);
    const { tasks } = this;
    const failure = error === null ? "" : `The agent's turn ended with an error: ${error}`;
    if (written.length > 0) {
      const text = joinMessages(written);
      return { kind: "reply", text: failure ? `${text}\n\n${failure}` : text, tasks };
    }
    if (failure) return { kind: "reply", text: failure, tasks };
    if (this.lastTold !== null) return { kind: "told" };
    return { kind: "reply", text: "The agent finished without a text reply.", tasks };
  }

  private settle(outcome: RelayOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    clearTimeout(this.idleTimer ?? undefined);
    clearTimeout(this.deadline ?? undefined);
    clearTimeout(this.updateTimer);
    clearTimeout(this.newsTimer);
    this.idleTimer = null;
    this.deadline = null;
    this.resolveResult(outcome);
  }
}

/**
 * What an agent writes after its reply, when a subagent or a background job wakes it again. It ends
 * when somebody sends the agent something: what it writes then is for them.
 */
export class LateTexts {
  private readonly unsubscribe: () => void;
  private readonly endedMessages = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly deps: AgentRelayDeps,
    private readonly input: {
      agentId: string;
      /** The user knows what the agent wrote up to this row. */
      afterSeq: number;
      onText: (text: string) => void;
    },
  ) {
    this.unsubscribe = deps.agentManager.subscribe((event) => this.onEvent(event), {
      agentId: input.agentId,
      replayState: false,
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.unsubscribe();
  }

  private onEvent(event: AgentManagerEvent): void {
    if (event.type === "agent_stream" && event.event.type === "timeline") {
      if (isPromptFromOutside(event.event.item)) this.stop();
      return;
    }
    if (event.type === "assistant_message_ended" && event.isComplete) {
      this.endedMessages.add(event.messageId);
    } else if (event.type !== "agent_state" || this.isRunning()) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.tell();
    }, TEXT_SETTLE_MS);
  }

  private isRunning(): boolean {
    return this.deps.agentManager.hasInFlightRun(this.input.agentId);
  }

  private async tell(): Promise<void> {
    const { agentId } = this.input;
    try {
      const tail = await this.deps.agentManager.fetchTimeline(agentId, {
        direction: "tail",
        limit: DELIVERY_LOOKBACK_ROWS,
      });
      if (this.stopped) return;
      const isOver = !this.isRunning();
      const written = tail.rows.flatMap(({ item, seq }) => {
        if (item.type !== "assistant_message" || isVoiceMirrorItem(item)) return [];
        const text = item.text.trim();
        const isDone = isOver || this.endedMessages.has(item.messageId ?? "");
        return text && isDone && seq > this.input.afterSeq ? [{ seq, text, finished: true }] : [];
      });
      if (written.length === 0) return;
      this.input.afterSeq = written.at(-1)!.seq;
      this.input.onText(joinMessages(written));
    } catch (error) {
      this.deps.logger.warn({ err: error, agentId }, "live_voice.late_text_failed");
    }
  }
}
