import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { captureStagedProviderSwitch } from "@/composer/provider-switch";
import type { useHostRuntimeClient } from "@/runtime/host-runtime";

/** What a thread box can do. Each resolves false or null when the host refused, after saying why. */
export interface ThreadActions {
  /** `toFork` turns a thread of the agent over to a fork, which answers it from then on. */
  reply(thread: DocThread, body: string, options: { toFork: boolean }): Promise<boolean>;
  sendAgain(thread: DocThread): Promise<boolean>;
  setClosed(threadId: string, closed: boolean): Promise<boolean>;
  markRead(threadId: string): void;
  summarize(threadId: string): Promise<string | null>;
  sendSummary(threadId: string, summary: string): Promise<boolean>;
}

type RunRequest = <T extends { error: string | null }>(
  request: () => Promise<T>,
) => Promise<T | null>;

export function createThreadActions({
  client,
  serverId,
  cwd,
  run,
}: {
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>;
  serverId: string;
  cwd: string;
  /** Says why a request failed, and then resolves with null. */
  run: RunRequest;
}): ThreadActions {
  return {
    async reply(thread, body, { toFork }) {
      const request = { cwd, threadId: thread.id, body, send: true };
      if (!toFork || thread.answeredBy === "fork") {
        return (
          (await run(() => client.docThreadsRequest("doc_threads.reply.request", request))) !== null
        );
      }
      const forkRequest = {
        ...request,
        answeredBy: "fork" as const,
        ...pickedProvider(serverId, thread.agentId),
      };
      const options = { timeout: FORK_START_TIMEOUT_MS };
      return (
        (await run(() =>
          client.docThreadsRequest("doc_threads.reply.request", forkRequest, options),
        )) !== null
      );
    },
    async sendAgain({ agentId, id }) {
      const request = { cwd, agentId, threadIds: [id] };
      return (
        (await run(() => client.docThreadsRequest("doc_threads.send_all.request", request))) !==
        null
      );
    },
    async setClosed(threadId, closed) {
      const request = { cwd, threadId, resolved: closed };
      return (
        (await run(() => client.docThreadsRequest("doc_threads.resolve.request", request))) !== null
      );
    },
    markRead(threadId) {
      void run(() => client.docThreadsRequest("doc_threads.mark_read.request", { threadId }));
    },
    async summarize(threadId) {
      const response = await run(() =>
        client.docThreadsRequest(
          "doc_threads.summarize.request",
          { threadId },
          { timeout: SUMMARY_TIMEOUT_MS },
        ),
      );
      return response?.summary ?? null;
    },
    async sendSummary(threadId, summary) {
      const request = { threadId, summary };
      return (
        (await run(() => client.docThreadsRequest("doc_threads.send_summary.request", request))) !==
        null
      );
    },
  };
}

/** What the message field of the agent already shows, so a fork runs on it. */
export function pickedProvider(serverId: string, agentId: string) {
  const picked = captureStagedProviderSwitch(serverId, agentId);
  return picked ? { providerSwitch: picked.snapshot } : {};
}

/** The host answers once the fork runs. */
export const FORK_START_TIMEOUT_MS = 120_000;
/** The fork may have to start again before it can write. */
const SUMMARY_TIMEOUT_MS = 180_000;
