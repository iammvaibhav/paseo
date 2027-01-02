import type { DocThread } from "./types.js";

type ThreadFacts = Pick<DocThread, "answering" | "busy" | "delivery" | "messages" | "unread">;

/**
 * What a thread's dot shows, and whether "Archive finished threads" closes it: only one that is
 * `read` has no dot, and only that is closed.
 */
export type DocThreadState = "running" | "failed" | "unread" | "open" | "read";

/** Whether the user is waiting for an answer in the thread. */
export function isAnswering({ answering, delivery }: ThreadFacts): boolean {
  return answering !== undefined || delivery?.state === "working";
}

export function isWaitingForReply({ messages }: Pick<DocThread, "messages">): boolean {
  const last = messages.at(-1);
  // A summary is the user's too, but goes to the main agent.
  return last?.author === "user" && last.kind !== "summary";
}

/** The user's last message was not answered, and nobody is on it. */
export function isUnanswered(thread: ThreadFacts): boolean {
  return !isAnswering(thread) && isWaitingForReply(thread);
}

/** `isOpen`: its box stands open. Each device keeps that for itself, so the daemon cannot say. */
export function docThreadState(thread: ThreadFacts, isOpen = false): DocThreadState {
  if (isAnswering(thread) || thread.busy) return "running";
  if (isUnanswered(thread)) return "failed";
  if (!thread.unread) return isOpen ? "open" : "read";
  return thread.delivery?.state === "failed" ? "failed" : "unread";
}
