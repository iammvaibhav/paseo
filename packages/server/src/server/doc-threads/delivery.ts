import path from "node:path";
import type { Logger } from "pino";
import type { DocThreadDelivery } from "@getpaseo/protocol/doc-threads/types";
import type { AgentManager } from "../agent/agent-manager.js";
import { envelopeMessage } from "../agent/agent-messages/envelope.js";
import { AgentTurnBusyError, sendPreparedPromptToAgent } from "../agent/agent-prompt.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { DocThreadRecord } from "./store.js";

const NO_REPLY = "The agent finished without answering in this thread.";
const IDLE: DocThreadDelivery = { state: "idle" };

/** What the delivery needs from the agent layer. */
export interface DocThreadsAgentRunner {
  /** Steers a running turn, else starts one. Throws when the agent cannot take it. */
  send(input: {
    agentId: string;
    prompt: string;
    label: string;
  }): Promise<"steered" | "turn_started">;
  /** Resolves once the agent has nothing left to run. */
  settled(agentId: string): Promise<{ failed: boolean }>;
  lastMessage(agentId: string): Promise<string | null>;
}

export interface DocThreadsReplies {
  /** The agent's reply to the user's last message, when it has one. */
  answered(threadId: string): boolean;
  /** Posts the agent's chat answer into the thread. */
  postAgentReply(threadId: string, body: string): void;
  changed(threads: readonly DocThreadRecord[]): void;
}

/**
 * Hands threads to their agent and follows them until the agent answered.
 * State is per daemon run: after a restart a thread is idle, and the user can
 * send it again.
 */
export class DocThreadsDelivery {
  private readonly states = new Map<string, { delivery: DocThreadDelivery; attempt: number }>();
  private attempts = 0;

  constructor(
    private readonly runner: DocThreadsAgentRunner,
    private readonly replies: DocThreadsReplies,
    private readonly logger: Logger,
  ) {}

  stateOf(threadId: string): DocThreadDelivery {
    const state = this.states.get(threadId)?.delivery;
    if (!state) return IDLE;
    return state.state === "working" && this.replies.answered(threadId) ? IDLE : state;
  }

  /** Returns once the agent has the threads; its answers arrive as thread replies. */
  async send(agentId: string, threads: readonly DocThreadRecord[]): Promise<void> {
    const attempt = ++this.attempts;
    const set = (affected: readonly DocThreadRecord[], delivery: DocThreadDelivery) => {
      const current = affected.filter(
        (thread) => (this.states.get(thread.id)?.attempt ?? 0) <= attempt,
      );
      for (const thread of current) this.states.set(thread.id, { delivery, attempt });
      if (current.length > 0) this.replies.changed(current);
    };
    set(threads, { state: "working" });
    try {
      const previousMessage = await this.runner.lastMessage(agentId);
      const disposition = await this.runner.send({
        agentId,
        prompt: formatDocThreadPrompt(threads),
        label: threads.map(threadLabel).join(", "),
      });
      void this.follow({ agentId, threads, attempt, disposition, previousMessage, set });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set(threads, { state: "failed", error: message });
      throw error;
    }
  }

  private async follow(input: {
    agentId: string;
    threads: readonly DocThreadRecord[];
    attempt: number;
    disposition: "steered" | "turn_started";
    previousMessage: string | null;
    set: (threads: readonly DocThreadRecord[], delivery: DocThreadDelivery) => void;
  }): Promise<void> {
    const { agentId, threads, attempt, disposition, previousMessage, set } = input;
    try {
      const { failed } = await this.runner.settled(agentId);
      // A later comment in the same thread has its own follower.
      const mine = threads.filter((thread) => this.states.get(thread.id)?.attempt === attempt);
      const open = mine.filter((thread) => !this.replies.answered(thread.id));
      if (open.length === 0) {
        set(mine, IDLE);
        return;
      }
      const message = failed ? null : await this.runner.lastMessage(agentId);
      // After a steer the last message is about the work the agent was already doing, and one
      // message cannot answer several threads.
      if (
        disposition === "turn_started" &&
        open.length === 1 &&
        message &&
        message !== previousMessage
      ) {
        this.replies.postAgentReply(open[0]!.id, message);
        set(open, IDLE);
        return;
      }
      set(open, { state: "failed", error: NO_REPLY });
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Doc threads: could not follow the agent");
      set(threads, { state: "failed", error: NO_REPLY });
    }
  }
}

export function createAgentRunner(options: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}): DocThreadsAgentRunner {
  const { agentManager } = options;
  /** A pending permission ends a wait early, so wait on until no turn is left. */
  const settled = async (agentId: string): Promise<{ failed: boolean }> => {
    for (;;) {
      const { status, permission } = await agentManager.waitForAgentEvent(agentId);
      if (!permission) return { failed: status === "error" };
      await permissionResolved(agentManager, agentId);
    }
  };
  return {
    settled,
    async lastMessage(agentId) {
      return await agentManager.getLastAssistantMessage(agentId);
    },
    async send({ agentId, prompt, label }) {
      const message = envelopeMessage(prompt, { kind: "file-comment", label });
      for (;;) {
        try {
          const { disposition } = await sendPreparedPromptToAgent({
            ...options,
            agentId,
            prompt: message.prompt,
            activeTurnBehavior: "steer",
            replaceRunning: false,
            runOptions: { clientMessageId: message.messageId },
          });
          return disposition === "steered" ? "steered" : "turn_started";
        } catch (error) {
          // The provider cannot steer: the comment waits for the running turn.
          if (!(error instanceof AgentTurnBusyError)) throw error;
          await settled(agentId);
        }
      }
    },
  };
}

function permissionResolved(agentManager: AgentManager, agentId: string): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe = () => {};
    const check = () => {
      if (done || (agentManager.getAgent(agentId)?.pendingPermissions.size ?? 0) > 0) return;
      done = true;
      unsubscribe();
      resolve();
    };
    unsubscribe = agentManager.subscribe(check, { agentId, replayState: true });
    if (done) unsubscribe();
  });
}

function threadLabel(thread: DocThreadRecord): string {
  return `${thread.path}:${thread.anchor.startLine}`;
}

/** The path the agent can open from its directory, whatever it has as cwd. */
function threadFile(thread: DocThreadRecord): string {
  return path.resolve(thread.cwd, thread.path);
}

export function formatDocThreadPrompt(threads: readonly DocThreadRecord[]): string {
  const sections = threads.map((thread) => {
    const { startLine, endLine, quote } = thread.anchor;
    const lines = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
    const earlier = thread.messages.slice(0, -1);
    return [
      `Thread ${thread.id}, ${threadFile(thread)}, ${lines} when it was started:`,
      `> ${quote.replace(/\n/g, "\n> ")}`,
      ...(earlier.length > 0
        ? [
            "Earlier in the thread:",
            ...earlier.map((message) => `[${message.author}] ${message.body}`),
          ]
        : []),
      `[user] ${thread.messages.at(-1)?.body ?? ""}`,
    ].join("\n\n");
  });
  return [
    ...sections,
    "The user commented on a file and reads the answer next to that line, not in this chat. " +
      `Answer ${threads.length === 1 ? "the thread" : "each thread"} with the reply_to_thread tool (threadId, body). ` +
      "If it is a question, answer it and change nothing. If it asks for a change, make it, then say in the thread what you did.",
  ].join("\n\n");
}
