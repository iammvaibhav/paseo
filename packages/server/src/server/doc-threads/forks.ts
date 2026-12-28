import type { Logger } from "pino";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentManager, AgentManagerEvent } from "../agent/agent-manager.js";
import type {
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import type { AgentAttachment, QueuedProviderSwitch } from "../messages.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { openThreadFork } from "../agent/fork-agent.js";
import { resolveAgentPrompt } from "../agent/prompt-attachments.js";
import type { AgentSender } from "./send.js";
import type { DocThreadRecord } from "./store.js";

const UNFINISHED_CHARS = 4_000;

/** What the forks do, for their threads to show. */
export interface ThreadForkEvents {
  working(threadId: string): void;
  /** All of the answer so far. */
  writing(threadId: string, text: string): void;
  answered(threadId: string, text: string): void;
  ended(threadId: string, error: string | null): void;
  /** It began or stopped waiting for a permission, or having work of its own left. */
  waiting(threadId: string): void;
}

/** Which agent answers a thread, as saved with it. */
export interface ThreadForkRegistry {
  all(): Array<{ threadId: string; agentId: string }>;
  get(threadId: string): { agentId: string | null; session: string | null };
  set(threadId: string, agentId: string): void;
}

export interface ForkMessage {
  thread: DocThreadRecord;
  /** What a new fork is told before the question. */
  introduction: string;
  /** What an existing fork has not heard of the thread. */
  news?: string | null;
  question: string;
  attachments?: AgentAttachment[];
  /** What a new fork runs on when it is not what the original does. */
  picked?: QueuedProviderSwitch;
}

interface ForkTurn {
  /** The message being written. */
  answer: string;
  messageId?: string;
  /** Writes the summary, which is not a message of the thread. */
  isQuiet: boolean;
}

/**
 * The agents that answer forked threads. Each is an ordinary agent with everything the original
 * has. It is a background agent, which keeps it out of tabs and lists, and it is archived with its
 * thread; a later message brings it back.
 */
export class ThreadForks {
  /** Fork agent → thread. */
  private readonly threads: Map<string, string>;
  private readonly turns = new Map<string, ForkTurn>();
  private readonly quiet = new Set<string>();
  /** One message at a time per thread, so that two do not make two forks. */
  private readonly tails = new Map<string, Promise<unknown>>();
  /** What the threads last heard of `isBusy`. */
  private readonly busy = new Map<string, boolean>();

  constructor(
    private readonly options: {
      paseoHome: string;
      agentManager: AgentManager;
      agentStorage: AgentStorage;
      sender: AgentSender;
      /** Whether messages wait in the agent's queue. */
      hasQueuedMessages(agentId: string): boolean;
      registry: ThreadForkRegistry;
      events: ThreadForkEvents;
      logger: Logger;
    },
  ) {
    this.threads = new Map(
      options.registry.all().map(({ agentId, threadId }) => [agentId, threadId]),
    );
    options.agentManager.subscribe((event) => this.follow(event), { replayState: false });
  }

  /** Resolves once the fork has the message; what it does with it arrives as events. */
  send(message: ForkMessage): Promise<void> {
    return this.enqueue(message.thread.id, async () => {
      const { agentId, prompt } = await this.open(message);
      await this.options.sender.send({ agentId, prompt });
    });
  }

  /** Has the fork write something that does not belong into the thread. */
  ask(message: ForkMessage): Promise<string> {
    return this.enqueue(message.thread.id, async () => {
      const { agentManager, sender } = this.options;
      const { agentId, prompt } = await this.open(message);
      if (agentManager.getAgent(agentId)) await sender.settled(agentId);
      this.quiet.add(agentId);
      try {
        await sender.send({ agentId, prompt });
        const { failed } = await sender.settled(agentId);
        const answer = failed ? null : await agentManager.getLastAssistantMessage(agentId);
        if (!answer?.trim()) throw new Error("The fork finished without an answer.");
        return answer.trim();
      } finally {
        this.quiet.delete(agentId);
      }
    });
  }

  /** Archives the thread's fork, which ends what it runs. */
  remove(threadId: string): Promise<void> {
    const stopped = this.archive(threadId);
    // One that is still starting is not known yet.
    return this.enqueue(threadId, async () => {
      await stopped;
      await this.archive(threadId);
    });
  }

  private async archive(threadId: string): Promise<void> {
    const { agentId } = this.options.registry.get(threadId);
    if (!agentId) return;
    this.threads.delete(agentId);
    this.turns.delete(agentId);
    this.busy.delete(threadId);
    const record = await this.options.agentStorage.get(agentId);
    if (record && !record.archivedAt) {
      await this.options.agentManager.archiveAgentForClient(agentId);
    }
  }

  needsPermission(threadId: string): boolean {
    const { agentId } = this.options.registry.get(threadId);
    const agent = agentId ? this.options.agentManager.getAgent(agentId) : null;
    return (agent?.pendingPermissions.size ?? 0) > 0;
  }

  /** A message is on its way to the fork, or it or an agent it started has something left to do. */
  isBusy(threadId: string): boolean {
    if (this.tails.has(threadId)) return true;
    const { agentId } = this.options.registry.get(threadId);
    if (!agentId) return false;
    const { agentManager, hasQueuedMessages } = this.options;
    return agentManager.hasUnfinishedWork(agentId) || hasQueuedMessages(agentId);
  }

  private enqueue<T>(threadId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(threadId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(run);
    this.tails.set(threadId, result);
    const clear = () => {
      if (this.tails.get(threadId) !== result) return;
      this.tails.delete(threadId);
      this.announceBusy(threadId);
    };
    void result.then(clear, clear);
    return result;
  }

  private async open(message: ForkMessage) {
    const { thread, introduction, news, question, picked, attachments = [] } = message;
    const { agentManager, agentStorage, registry } = this.options;
    const saved = registry.get(thread.id);
    if (saved.agentId && (await agentStorage.get(saved.agentId))) {
      this.threads.set(saved.agentId, thread.id);
      const text = news ? `${news}\n\n${question}` : question;
      return { agentId: saved.agentId, prompt: await this.prompt(text, attachments) };
    }
    const session = parseSession(saved.session);
    const { agentId, attachments: history } = await openThreadFork({
      agentManager,
      agentStorage,
      sourceAgentId: thread.agentId,
      title: titleOf(question),
      session,
      ...(picked ? { picked } : {}),
    });
    registry.set(thread.id, agentId);
    this.threads.set(agentId, thread.id);
    const context = session
      ? FORMER_LIMIT_LIFTED
      : [introduction, await this.unfinished(thread.agentId)].filter(Boolean).join("\n\n");
    return {
      agentId,
      prompt: await this.prompt(`${context}\n\n${question}`, [...history, ...attachments]),
    };
  }

  private async prompt(text: string, attachments: AgentAttachment[]): Promise<AgentPromptInput> {
    const { paseoHome, logger } = this.options;
    return (await resolveAgentPrompt({ paseoHome, text, attachments, logger })).prompt;
  }

  /** A provider saves a message once it is complete, so the copy lacks the one being written. */
  private async unfinished(agentId: string): Promise<string | null> {
    const { agentManager } = this.options;
    if (!agentManager.hasInFlightRun(agentId)) return null;
    const { rows } = await agentManager.fetchTimeline(agentId, { direction: "tail", limit: 1 });
    const last = rows.at(-1)?.item;
    if (last?.type !== "assistant_message") return null;
    return `The main chat was in the middle of this message:\n\n${last.text.slice(-UNFINISHED_CHARS)}`;
  }

  private follow(event: AgentManagerEvent): void {
    if (this.threads.size === 0) return;
    if (event.type === "agent_stream") {
      const threadId = this.threads.get(event.agentId);
      if (threadId) this.followTurn(threadId, event.agentId, event.event);
      return;
    }
    const agentId = changedAgentOf(event);
    const threadId = agentId && this.threadAbove(agentId);
    if (threadId) this.announceBusy(threadId);
  }

  private announceBusy(threadId: string): void {
    const isBusy = this.isBusy(threadId);
    if (this.busy.get(threadId) === isBusy) return;
    this.busy.set(threadId, isBusy);
    this.options.events.waiting(threadId);
  }

  /** The thread of a fork, or of the one that started this agent. */
  private threadAbove(agentId: string): string | undefined {
    let current: string | null = agentId;
    while (current) {
      const threadId = this.threads.get(current);
      if (threadId) return threadId;
      current = getParentAgentIdFromLabels(this.options.agentManager.getAgent(current)?.labels);
    }
    return undefined;
  }

  private followTurn(threadId: string, agentId: string, event: AgentStreamEvent): void {
    const { events } = this.options;
    const turn = this.turns.get(agentId);
    switch (event.type) {
      case "turn_started": {
        const isQuiet = this.quiet.has(agentId);
        this.turns.set(agentId, { answer: "", isQuiet });
        if (!isQuiet) events.working(threadId);
        return;
      }
      case "permission_requested":
      case "permission_resolved":
        events.waiting(threadId);
        return;
      case "timeline":
        if (turn && !turn.isQuiet) this.read(threadId, turn, event);
        return;
      case "turn_completed":
      case "turn_failed":
      case "turn_canceled":
        this.turns.delete(agentId);
        if (!turn || turn.isQuiet) return;
        if (event.type === "turn_completed") this.post(threadId, turn);
        if (event.type !== "turn_failed" && event.nextTurnPending) return;
        events.ended(threadId, failureOf(event));
    }
  }

  /**
   * A message is an answer unless a tool call follows it: then it was on the way to one. A turn has
   * several when another question or the result of a job came in.
   */
  private read(
    threadId: string,
    turn: ForkTurn,
    { item }: Extract<AgentStreamEvent, { type: "timeline" }>,
  ): void {
    if (item.type === "tool_call") turn.answer = "";
    if (item.type !== "assistant_message") return;
    if (item.messageId && item.messageId !== turn.messageId) {
      this.post(threadId, turn);
      turn.messageId = item.messageId;
    }
    turn.answer += item.text;
    this.options.events.writing(threadId, turn.answer);
  }

  private post(threadId: string, turn: ForkTurn): void {
    const answer = turn.answer.trim();
    turn.answer = "";
    if (answer) this.options.events.answered(threadId, answer);
  }
}

/** The agent whose own work may have begun or ended. */
function changedAgentOf(event: AgentManagerEvent): string | null {
  switch (event.type) {
    case "agent_state":
      return event.agent.id;
    case "background_work":
    case "waiting_on":
      return event.agentId;
    case "provider_subagent":
      return event.event.type === "upsert"
        ? event.event.subagent.parentAgentId
        : event.event.parentAgentId;
    default:
      return null;
  }
}

/**
 * COMPAT(readOnlyForks): forks made before 2026-12-27 were told they may only read and search, and
 * that is in their history. Remove after 2027-03-27, with `fork_session`.
 */
const FORMER_LIMIT_LIFTED = "The limit this thread started with, to only read and search, is gone.";

function failureOf(
  event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_failed" | "turn_canceled" }>,
): string | null {
  if (event.type === "turn_failed") return event.error;
  return event.type === "turn_canceled" ? event.reason : null;
}

const TITLE_CHARS = 60;

function titleOf(question: string): string {
  const line = question.replace(/\s+/g, " ").trim();
  return `Thread: ${line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line}`;
}

function parseSession(stored: string | null): AgentPersistenceHandle | null {
  return stored ? (JSON.parse(stored) as AgentPersistenceHandle) : null;
}
