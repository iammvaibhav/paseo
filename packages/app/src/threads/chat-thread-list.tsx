import { useCallback, useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { placeOf } from "./chat-thread-box";
import { useChatThreads } from "./context";
import { isAnswering, isUnanswered } from "./state";
import { ThreadList, type ThreadListItem } from "./thread-list";
import { useArchiveFinishedThreads } from "./use-archive-finished-threads";

const NO_THREADS: readonly DocThread[] = [];

/** The open threads of the chat around it, on messages, pages and files. */
export function ChatThreadList() {
  const { t } = useTranslation();
  const chat = useChatThreads();
  const threads = chat?.threads ?? NO_THREADS;
  const archiveFinished = useArchiveFinishedThreads(chat, threads);
  const items = useMemo(
    () =>
      threads
        .filter((thread) => thread.status === "open")
        .toReversed()
        .map((thread) => toItem(thread, t)),
    [t, threads],
  );
  const openThread = chat?.openThread;
  const setClosed = chat?.setClosed;
  const open = useCallback((threadId: string) => openThread?.(threadId), [openThread]);
  const close = useCallback((threadId: string) => void setClosed?.(threadId, true), [setClosed]);
  return (
    <ThreadList
      threads={items}
      onOpen={open}
      onClose={close}
      finishedCount={archiveFinished.eligibleCount}
      archiveFinishedStatus={archiveFinished.status}
      onArchiveFinished={archiveFinished.archiveFinished}
    />
  );
}

function toItem(thread: DocThread, t: TFunction): ThreadListItem {
  return {
    id: thread.id,
    title: thread.messages[0]?.body.replace(/\s+/g, " ") ?? "",
    place: placeOf(thread, t),
    state: stateOf(thread),
    answeredByFork: thread.answeredBy === "fork",
  };
}

function stateOf(thread: DocThread): ThreadListItem["state"] {
  if (isAnswering(thread)) return "answering";
  if (isUnanswered(thread)) return "failed";
  return thread.unread ? "new" : "read";
}
