import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DocThread, DocThreadRecipient } from "@getpaseo/protocol/doc-threads/types";
import { useToast } from "@/contexts/toast-context";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { ThreadActions } from "./thread-view";
import { withAnswerPiece } from "@/threads/state";
import { digestText } from "./digest";
import type { LineRange, ThreadLines } from "./lines";

const NO_THREADS: DocThread[] = [];
const NO_RECIPIENTS: DocThreadRecipient[] = [];
/** Places threads in the edited text once typing pauses; the editor moves them meanwhile. */
const EDIT_SETTLE_MS = 600;
/** Beyond this the daemon places threads in the file on disk instead. */
const MAX_CONTENT_CHARS = 2_000_000;

export interface FileThreads extends ThreadActions {
  threads: DocThread[];
  recipients: DocThreadRecipient[];
  /** Null when the host refused, after saying why. */
  create(input: { agentId: string; range: ThreadLines; body: string }): Promise<DocThread | null>;
}

function fileThreadsQueryRoot(serverId: string) {
  return ["file-threads", serverId] as const;
}

/**
 * The threads on one open file. They live on the host, so the same ones show in
 * VS Code Web. Null when the host cannot list threads per directory.
 */
export function useFileThreads(input: {
  serverId: string;
  cwd: string | null | undefined;
  path: string;
  /** Null until the file is read. */
  content: string | null;
}): FileThreads | null {
  const { serverId, path } = input;
  const cwd = input.cwd ?? "";
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "docThreadsWorkspace");
  // A host refuses a subscription to an event it does not know.
  const streamsAnswers = useHostFeature(serverId, "chatThreads");
  const queryClient = useQueryClient();
  const toast = useToast();
  const content = useSettledText(input.content);
  const digest = useMemo(() => (content === null ? null : digestText(content)), [content]);
  const enabled = Boolean(client && connected && supported && cwd && content !== null);
  const list = useFetchQuery({
    queryKey: [...fileThreadsQueryRoot(serverId), "list", cwd, path, digest] as const,
    dataShape: "list",
    staleTimeMs: 5_000,
    enabled,
    queryFn: async () => {
      if (!client) return NO_THREADS;
      const response = await client.docThreadsRequest("doc_threads.list.request", {
        cwd,
        path,
        ...(content !== null && content.length <= MAX_CONTENT_CHARS ? { content } : {}),
      });
      if (response.error) throw new Error(response.error);
      return response.threads;
    },
  });
  const recipients = useFetchQuery({
    queryKey: [...fileThreadsQueryRoot(serverId), "recipients", cwd] as const,
    dataShape: "list",
    staleTimeMs: 10_000,
    enabled,
    queryFn: async () => {
      if (!client) return NO_RECIPIENTS;
      const response = await client.docThreadsRequest("doc_threads.recipients.request", { cwd });
      if (response.error) throw new Error(response.error);
      return response.recipients;
    },
  });

  useEffect(() => {
    if (!client || !enabled) return;
    const queryKey = [...fileThreadsQueryRoot(serverId), "list"];
    const refetch = () => void queryClient.invalidateQueries({ queryKey });
    const observation = client.observeEvents(
      streamsAnswers ? ["doc_threads.changed", "doc_threads.answering"] : ["doc_threads.changed"],
    );
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "doc_threads.changed") refetch();
        if (message.type !== "doc_threads.answering") return;
        for (const [key, current] of queryClient.getQueriesData<DocThread[]>({ queryKey })) {
          const next = current && withAnswerPiece(current, message);
          if (next) queryClient.setQueryData<DocThread[]>(key, next);
          else if (next === null) refetch();
        }
      },
    });
    return () => {
      void observation
        .release()
        .catch((error) => console.warn("[FileThreads] Failed to release change feed", error));
    };
  }, [client, enabled, queryClient, serverId, streamsAnswers]);

  /** Null when the host refused, after saying why; the caller keeps what was typed. */
  const run = useCallback(
    async <T extends { error: string | null }>(request: () => Promise<T>): Promise<T | null> => {
      try {
        const response = await request();
        if (response.error) throw new Error(response.error);
        await queryClient.invalidateQueries({ queryKey: fileThreadsQueryRoot(serverId) });
        return response;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return null;
      }
    },
    [queryClient, serverId, toast],
  );

  const liveContent = input.content;
  const threads = list.data ?? NO_THREADS;
  const agents = recipients.data ?? NO_RECIPIENTS;
  return useMemo(() => {
    if (!client || !supported || !cwd || liveContent === null) return null;
    return {
      threads,
      recipients: agents,
      create: async ({ agentId, range, body }) => {
        const response = await run(() =>
          client.docThreadsRequest("doc_threads.create.request", {
            cwd,
            agentId,
            path,
            anchor: { ...range, quote: quoteOf(liveContent, range) },
            body,
            send: true,
          }),
        );
        return response?.thread ?? null;
      },
      reply: async (threadId, body) =>
        (await run(() =>
          client.docThreadsRequest("doc_threads.reply.request", {
            cwd,
            threadId,
            body,
            send: true,
          }),
        )) !== null,
      resolve: async (threadId, resolved) =>
        (await run(() =>
          client.docThreadsRequest("doc_threads.resolve.request", { cwd, threadId, resolved }),
        )) !== null,
      sendAgain: async (thread) =>
        (await run(() =>
          client.docThreadsRequest("doc_threads.send_all.request", {
            cwd,
            agentId: thread.agentId,
            threadIds: [thread.id],
          }),
        )) !== null,
      markRead: (threadId) => {
        void run(() => client.docThreadsRequest("doc_threads.mark_read.request", { threadId }));
      },
    } satisfies FileThreads;
  }, [agents, client, cwd, liveContent, path, run, supported, threads]);
}

/** The text once it stopped changing; a file that was just read counts at once. */
function useSettledText(text: string | null): string | null {
  const [settled, setSettled] = useState(text);
  if (settled === null && text !== null) setSettled(text);
  useEffect(() => {
    if (settled === text) return;
    const timer = setTimeout(() => setSettled(text), EDIT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settled, text]);
  return settled;
}

/** The lines the thread is about. A blank line is quoted as its line break. */
function quoteOf(content: string, range: LineRange): string {
  const lines = content.split(/\r?\n/).slice(range.startLine - 1, range.endLine);
  return lines.join("\n") || "\n";
}
