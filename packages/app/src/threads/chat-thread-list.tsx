import { useCallback, useMemo } from "react";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { placeOf } from "./chat-thread-box";
import { useChatThreads } from "./context";
import { isAnswering, isUnanswered } from "./state";
import { ThreadList, type ThreadListItem } from "./thread-list";

/** The open threads of the chat around it, on messages, pages and files. */
export function ChatThreadList() {
  const chat = useChatThreads();
  const threads = chat?.threads;
  const items = useMemo(
    () =>
      (threads ?? [])
        .filter((thread) => thread.status === "open")
        .toReversed()
        .map(toItem),
    [threads],
  );
  const setOpen = chat?.setOpen;
  const setClosed = chat?.setClosed;
  const open = useCallback(
    (threadId: string) => setOpen?.({ kind: "thread", threadId }),
    [setOpen],
  );
  const close = useCallback((threadId: string) => void setClosed?.(threadId, true), [setClosed]);
  return <ThreadList threads={items} onOpen={open} onClose={close} />;
}

function toItem(thread: DocThread): ThreadListItem {
  return {
    id: thread.id,
    title: thread.messages[0]?.body.replace(/\s+/g, " ") ?? "",
    place: placeOf(thread),
    state: stateOf(thread),
    answeredByFork: thread.answeredBy === "fork",
  };
}

function stateOf(thread: DocThread): ThreadListItem["state"] {
  if (isAnswering(thread)) return "answering";
  if (isUnanswered(thread)) return "failed";
  return thread.unread ? "new" : "read";
}
