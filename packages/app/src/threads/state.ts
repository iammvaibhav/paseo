import { isAnswering, isUnanswered, isWaitingForReply } from "@getpaseo/protocol/doc-threads/state";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";

/**
 * What the agent itself had of the thread, for the agent's own chat: a thread can have gone to a
 * fork, which is no longer the agent's work.
 */
export function agentsPartOf(thread: DocThread): { question?: string; isAnswering: boolean } {
  const forkStart = thread.messages.findIndex(({ kind }) => kind === "fork");
  const messages = forkStart < 0 ? thread.messages : thread.messages.slice(0, forkStart);
  return {
    question: messages.findLast(({ author }) => author === "user")?.body,
    isAnswering:
      forkStart < 0 ? isAnswering(thread) : thread.busy === true && isWaitingForReply({ messages }),
  };
}

/** What happens to the user's last message. */
export type ThreadProgress =
  /** On its way: the agent takes it at its next step. */
  | { state: "waiting" }
  | { state: "answering"; text: string }
  | {
      state: "failed";
      error: string;
      /** False when it failed after an answer: there is no message to send again. */
      canSendAgain: boolean;
    };

export const WAITING: ThreadProgress = { state: "waiting" };

export function progressOf(thread: DocThread, notAnswered: string): ThreadProgress | null {
  if (thread.answering !== undefined) return { state: "answering", text: thread.answering };
  if (isAnswering(thread)) {
    return thread.answeredBy === "fork" ? { state: "answering", text: "" } : WAITING;
  }
  const canSendAgain = isUnanswered(thread);
  const hasFailed = canSendAgain || thread.delivery?.state === "failed";
  if (thread.status === "resolved" || !hasFailed) return null;
  return { state: "failed", error: thread.delivery?.error ?? notAnswered, canSendAgain };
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
