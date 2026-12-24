import { useCallback, useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  DocThread,
  DocThreadAnswerer,
  DocThreadSubject,
} from "@getpaseo/protocol/doc-threads/types";
import { useToast } from "@/contexts/toast-context";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { QuoteAnchor } from "./quote-range";
import { withAnswerPiece } from "./state";

const NO_THREADS: DocThread[] = [];

export interface NewThread {
  subject: DocThreadSubject;
  anchor: QuoteAnchor;
}

export interface AgentThreads {
  threads: readonly DocThread[];
  /** Null when the host refused, after saying why. */
  start(input: NewThread & { body: string; answeredBy: DocThreadAnswerer }): Promise<string | null>;
  reply(threadId: string, body: string): Promise<boolean>;
  sendAgain(thread: DocThread): Promise<boolean>;
  setClosed(threadId: string, closed: boolean): Promise<boolean>;
  markRead(threadId: string): void;
  /** Null when the fork could not write one, after saying why. */
  summarize(threadId: string): Promise<string | null>;
  sendSummary(threadId: string, summary: string): Promise<boolean>;
}

function agentThreadsKey(serverId: string, agentId: string) {
  return ["agent-threads", serverId, agentId] as const;
}

/** Every thread of an agent, on messages, pages and files. Null when its host has none to offer. */
export function useAgentThreads(serverId: string, agentId: string | null): AgentThreads | null {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "chatThreads");
  const queryClient = useQueryClient();
  const toast = useToast();
  const enabled = Boolean(client && connected && supported && agentId);
  const queryKey = useMemo(() => agentThreadsKey(serverId, agentId ?? ""), [agentId, serverId]);
  const { data: threads = NO_THREADS } = useFetchQuery({
    queryKey,
    dataShape: "list",
    staleTimeMs: 30_000,
    enabled,
    queryFn: async () => {
      if (!client || !agentId) return NO_THREADS;
      const response = await client.docThreadsRequest("doc_threads.list.request", {
        cwd: "",
        agentId,
        subjects: true,
      });
      if (response.error) throw new Error(response.error);
      return response.threads;
    },
  });

  useEffect(() => {
    if (!client || !enabled) return;
    const refetch = () => void queryClient.invalidateQueries({ queryKey });
    const observation = client.observeEvents(["doc_threads.changed", "doc_threads.answering"]);
    observation.subscribe({
      snapshot: refetch,
      update: (message) => {
        if (message.type === "doc_threads.changed" && message.agentId === agentId) refetch();
        if (message.type !== "doc_threads.answering" || message.agentId !== agentId) return;
        const current = queryClient.getQueryData<DocThread[]>(queryKey);
        const next = current && withAnswerPiece(current, message);
        if (next) queryClient.setQueryData<DocThread[]>(queryKey, next);
        else refetch();
      },
    });
    return () => {
      void observation
        .release()
        .catch((error) => console.warn("[Threads] Failed to release the change feed", error));
    };
  }, [agentId, client, enabled, queryClient, queryKey]);

  const run = useCallback(
    async <T extends { error: string | null }>(request: () => Promise<T>): Promise<T | null> => {
      try {
        const response = await request();
        if (response.error !== null) throw new Error(response.error);
        await queryClient.invalidateQueries({ queryKey });
        return response;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return null;
      }
    },
    [queryClient, queryKey, toast],
  );

  return useMemo(() => {
    if (!client || !supported || !agentId) return null;
    return {
      threads,
      async start({ subject, anchor, body, answeredBy }) {
        const response = await run(() =>
          client.docThreadsRequest("doc_threads.create.request", {
            cwd: "",
            agentId,
            subject,
            answeredBy,
            anchor: { ...anchor, startLine: 1, endLine: 1 },
            body,
            send: true,
          }),
        );
        return response?.thread?.id ?? null;
      },
      async reply(threadId, body) {
        const request = { cwd: "", threadId, body, send: true };
        return (
          (await run(() => client.docThreadsRequest("doc_threads.reply.request", request))) !== null
        );
      },
      async sendAgain(thread) {
        const request = { cwd: "", agentId, threadIds: [thread.id] };
        return (
          (await run(() => client.docThreadsRequest("doc_threads.send_all.request", request))) !==
          null
        );
      },
      async setClosed(threadId, closed) {
        const request = { cwd: "", threadId, resolved: closed };
        return (
          (await run(() => client.docThreadsRequest("doc_threads.resolve.request", request))) !==
          null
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
          (await run(() =>
            client.docThreadsRequest("doc_threads.send_summary.request", request),
          )) !== null
        );
      },
    } satisfies AgentThreads;
  }, [agentId, client, run, supported, threads]);
}

/** The fork may have to start again before it can write. */
const SUMMARY_TIMEOUT_MS = 180_000;
