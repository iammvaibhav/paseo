import { getPaseoToolLeafName } from "../tool-name-normalization.js";

/** What an agent is asked to write once it has replied in a thread and has nothing else to do. */
export const THREAD_CLOSING = "Done";

/** Also true for the start of it, while the agent writes it. */
export function isThreadClosing(text: string): boolean {
  const word = text.trim().replace(/[.!]$/, "");
  return word.length > 0 && THREAD_CLOSING.toLowerCase().startsWith(word.toLowerCase());
}

export function isThreadReplyTool(name: string): boolean {
  return (getPaseoToolLeafName(name) ?? name) === "reply_to_thread";
}
