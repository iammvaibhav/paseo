import {
  isThreadClosing,
  isThreadQuestion,
  isThreadReplyTool,
} from "@getpaseo/protocol/doc-threads/closing";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";

/**
 * Whether everything the agent wrote in a turn is for the side threads it was asked in. `items`
 * are the turn's, from what started it. What it writes before it replies is on the way to the
 * reply, or is the reply when it calls no tool for it. After a reply only the closing word does
 * not count.
 */
export function staysInThreads(items: readonly AgentTimelineItem[]): boolean {
  const [question, ...rest] = items;
  if (question?.type !== "tool_call" || !isThreadQuestion(question)) return false;
  /** The message it writes after a reply; null before one. */
  let after: string | null = null;
  const isSilent = () => !after?.trim() || isThreadClosing(after);
  for (const item of rest) {
    if (item.type === "user_message") return false;
    if (item.type === "assistant_message" && after !== null) after += item.text;
    if (item.type !== "tool_call") continue;
    if (!isSilent()) return false;
    if (isThreadReplyTool(item.name)) after = "";
    else if (isThreadQuestion(item)) after = null;
    else if (after !== null) after = "";
  }
  return isSilent();
}
