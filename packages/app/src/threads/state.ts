import type { DocThread } from "@getpaseo/protocol/doc-threads/types";

/** Whether the user is waiting for an answer in the thread. */
export function isAnswering(thread: DocThread): boolean {
  return thread.answering !== undefined || thread.delivery?.state === "working";
}

/** The user's last message was not answered, and nobody is on it. */
export function isUnanswered(thread: DocThread): boolean {
  const last = thread.messages.at(-1);
  return !isAnswering(thread) && last?.author === "user" && last.kind !== "summary";
}

/** What happens to the user's last message. */
export type ThreadProgress =
  /** On its way: the agent takes it at its next step. */
  { state: "waiting" } | { state: "answering"; text: string } | { state: "failed"; error: string };

export const WAITING: ThreadProgress = { state: "waiting" };

export function progressOf(thread: DocThread, notAnswered: string): ThreadProgress | null {
  if (thread.answering !== undefined) return { state: "answering", text: thread.answering };
  if (isAnswering(thread)) {
    return thread.answeredBy === "fork" ? { state: "answering", text: "" } : WAITING;
  }
  if (thread.status === "resolved" || !isUnanswered(thread)) return null;
  return { state: "failed", error: thread.delivery?.error ?? notAnswered };
}

/**
 * Adds the next piece of an answer. Null when an earlier piece is missing, and the list has to be
 * read again.
 */
export function withAnswerPiece(
  threads: DocThread[],
  piece: { threadId: string; offset: number; text: string },
): DocThread[] | null {
  const target = threads.find((thread) => thread.id === piece.threadId);
  if (!target) return threads;
  const sofar = target.answering ?? "";
  if (piece.offset > sofar.length) return null;
  const answering = sofar.slice(0, piece.offset) + piece.text;
  return threads.map((thread) => (thread === target ? { ...thread, answering } : thread));
}
