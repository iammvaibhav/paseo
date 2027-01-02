import { useCallback, useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { docThreadState, type DocThreadState } from "@getpaseo/protocol/doc-threads/state";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { placeOf } from "./chat-thread-box";
import { useChatThreads } from "./context";
import { isBoxOf, type OpenBox } from "./open-threads";
import { ThreadList, type ThreadListItem } from "./thread-list";
import { useArchiveFinishedThreads } from "./use-archive-finished-threads";

const NO_THREADS: readonly DocThread[] = [];
const NO_BOXES: readonly OpenBox[] = [];

/** The open threads of the chat around it, on messages, pages and files. */
export function ChatThreadList() {
  const { t } = useTranslation();
  const chat = useChatThreads();
  const threads = chat?.threads ?? NO_THREADS;
  const boxes = chat?.boxes ?? NO_BOXES;
  // The dot and what archiving covers are the same value.
  const rows = useMemo(
    () =>
      threads
        .filter((thread) => thread.status === "open")
        .toReversed()
        .map((thread) => {
          const isOpen = boxes.some((box) => isBoxOf(box, thread.id));
          return { thread, state: docThreadState(thread, isOpen) };
        }),
    [boxes, threads],
  );
  const archiveFinished = useArchiveFinishedThreads(chat, rows);
  const items = useMemo(() => rows.map(({ state, thread }) => toItem(thread, state, t)), [rows, t]);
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

function toItem(thread: DocThread, state: DocThreadState, t: TFunction): ThreadListItem {
  return {
    id: thread.id,
    title: thread.messages[0]?.body.replace(/\s+/g, " ") ?? "",
    place: placeOf(thread, t),
    state,
    answeredByFork: thread.answeredBy === "fork",
  };
}
