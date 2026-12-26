import { rm } from "node:fs/promises";
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentPersistenceHandle } from "../agent/agent-sdk-types.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { openThreadFork } from "../agent/fork-agent.js";
import { claudeTranscriptPath } from "../agent/providers/claude/project-dir.js";
import { buildAgentPrompt } from "../agent/prompt-attachments.js";
import type { DocThreadRecord } from "./store.js";

/** An idle fork holds a whole agent process; its session file brings it back in about a second. */
const IDLE_RELEASE_MS = 5 * 60_000;
const UNFINISHED_CHARS = 4_000;
const READ_ONLY =
  "This is a side thread. You can read and search, but not run commands, change anything or call other tools. Say what you would do instead.";

interface LiveFork {
  agentId: string;
  session: AgentPersistenceHandle | null;
  release: NodeJS.Timeout | null;
}

export interface ForkAsk {
  thread: DocThreadRecord;
  /** What a new fork is told before the question. */
  introduction: string;
  question: string;
  onText?: (text: string) => void;
}

/**
 * The forks that answer threads: one private copy of the agent per thread, closed after a while
 * without questions and deleted with the thread.
 */
export class ThreadForks {
  private readonly live = new Map<string, LiveFork>();
  /** One question at a time per thread. */
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(
    private readonly options: {
      agentManager: AgentManager;
      agentStorage: AgentStorage;
      /** As last saved: a thread that waited for its turn may hold an older one. */
      loadSession(threadId: string): string | null;
      saveSession(threadId: string, session: string | null): void;
      logger: Logger;
    },
  ) {}

  /** Resolves with the fork's answer. */
  ask(input: ForkAsk): Promise<string> {
    return this.enqueue(input.thread.id, () => this.answer(input));
  }

  /** Stops the thread's fork and deletes its session. A later question forks the agent again. */
  remove(threadId: string): Promise<void> {
    // Ends the answer being written. A fork that is still starting is not there yet, so its
    // session is deleted once it has answered, and before a later question.
    const stopped = this.release(threadId);
    return this.enqueue(threadId, async () => {
      await stopped;
      await this.release(threadId);
      const session = parseSession(this.options.loadSession(threadId));
      if (!session) return;
      this.options.saveSession(threadId, null);
      const file = await sessionFile(session);
      if (file) await rm(file, { force: true });
    });
  }

  private enqueue<T>(threadId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(threadId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(run);
    this.tails.set(threadId, result);
    const clear = () => {
      if (this.tails.get(threadId) === result) this.tails.delete(threadId);
    };
    void result.then(clear, clear);
    return result;
  }

  private async answer({ thread, introduction, question, onText }: ForkAsk): Promise<string> {
    const { agentManager } = this.options;
    const { fork, isNew, attachments } = await this.open(thread);
    if (fork.release) clearTimeout(fork.release);
    const text = isNew
      ? [introduction, await this.unfinished(thread.agentId), READ_ONLY, question]
          .filter(Boolean)
          .join("\n\n")
      : question;
    try {
      let answer = "";
      let messageEnded = false;
      for await (const event of agentManager.streamAgent(
        fork.agentId,
        buildAgentPrompt(text, undefined, attachments),
      )) {
        if (event.type === "permission_requested") {
          await agentManager.respondToPermission(fork.agentId, event.request.id, {
            behavior: "deny",
            message: READ_ONLY,
          });
        } else if (event.type === "turn_failed") {
          throw new Error(event.error);
        } else if (event.type === "timeline") {
          if (event.item.type !== "assistant_message") {
            // What it wrote before looking something up was not the answer yet.
            messageEnded = event.item.type === "tool_call";
            continue;
          }
          answer = messageEnded ? event.item.text : answer + event.item.text;
          messageEnded = false;
          onText?.(answer);
        }
      }
      if (!answer.trim()) throw new Error("The fork finished without an answer.");
      return answer.trim();
    } finally {
      this.keep(thread.id, fork);
    }
  }

  private async open(thread: DocThreadRecord) {
    const existing = this.live.get(thread.id);
    if (existing && this.options.agentManager.getAgent(existing.agentId)) {
      return { fork: existing, isNew: false, attachments: undefined };
    }
    const session = parseSession(this.options.loadSession(thread.id));
    const { attachments, ...opened } = await openThreadFork({
      agentManager: this.options.agentManager,
      agentStorage: this.options.agentStorage,
      sourceAgentId: thread.agentId,
      session,
    });
    const fork: LiveFork = { ...opened, release: null };
    this.live.set(thread.id, fork);
    if (fork.session) this.options.saveSession(thread.id, JSON.stringify(fork.session));
    return { fork, isNew: session === null, attachments };
  }

  /** A provider saves a message once it is complete, so the copy lacks the one being written. */
  private async unfinished(agentId: string): Promise<string | null> {
    const { agentManager } = this.options;
    if (!agentManager.hasInFlightRun(agentId)) return null;
    const { rows } = await agentManager.fetchTimeline(agentId, { direction: "tail", limit: 1 });
    const last = rows.at(-1)?.item;
    if (last?.type !== "assistant_message") return null;
    return `You were in the middle of writing this message:\n\n${last.text.slice(-UNFINISHED_CHARS)}`;
  }

  private keep(threadId: string, fork: LiveFork): void {
    if (this.live.get(threadId) !== fork) return;
    if (!fork.session) {
      fork.session = this.options.agentManager.getAgent(fork.agentId)?.persistence ?? null;
      if (fork.session) this.options.saveSession(threadId, JSON.stringify(fork.session));
    }
    if (fork.release) clearTimeout(fork.release);
    fork.release = setTimeout(() => void this.release(threadId), IDLE_RELEASE_MS);
    fork.release.unref();
  }

  private async release(threadId: string): Promise<void> {
    const fork = this.live.get(threadId);
    if (!fork) return;
    this.live.delete(threadId);
    if (fork.release) clearTimeout(fork.release);
    try {
      if (this.options.agentManager.getAgent(fork.agentId)) {
        await this.options.agentManager.archiveAgent(fork.agentId);
      }
    } catch (error) {
      this.options.logger.warn({ err: error, threadId }, "Thread fork did not close");
    }
  }
}

/** The file a provider keeps the fork's conversation in. */
async function sessionFile(session: AgentPersistenceHandle): Promise<string | null> {
  if (session.provider === "omp") return session.nativeHandle ?? null;
  const cwd = session.metadata?.cwd;
  if (session.provider !== "claude" || typeof cwd !== "string") return null;
  return await claudeTranscriptPath({ cwd, sessionId: session.sessionId });
}

function parseSession(stored: string | null): AgentPersistenceHandle | null {
  return stored ? (JSON.parse(stored) as AgentPersistenceHandle) : null;
}
