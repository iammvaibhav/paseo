import { getPaseoToolLeafName } from "../tool-name-normalization.js";

/** What an agent is asked to write once it has replied in a thread and has nothing else to do. */
export const THREAD_CLOSING = "Done";

/**
 * Whether this is all the agent says to end a turn after a thread's question. The user does not get
 * to see it. `isWriting` is for a text that is not complete: the start of the word counts too.
 */
export function isThreadClosing(text: string, { isWriting = false } = {}): boolean {
  const word = text.trim().toLowerCase();
  const closing = THREAD_CLOSING.toLowerCase();
  if (isWriting && word.length > 0 && closing.startsWith(word)) return true;
  return word === closing || word === `${closing}.`;
}

export function isThreadReplyTool(name: string): boolean {
  return (getPaseoToolLeafName(name) ?? name) === "reply_to_thread";
}

/** The row that stands for a thread's question in the agent's own chat. */
export function isThreadQuestion({ name }: { name: string }): boolean {
  return name === "answered_in_thread";
}
