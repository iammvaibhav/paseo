import { getPaseoToolLeafName } from "@getpaseo/protocol/tool-name-normalization";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";

/** The most the agent writes to close a turn that a thread started; the app hides this too. */
const CLOSING_LINE_CHARS = 200;

/**
 * Whether everything the agent wrote in a turn is for the side threads it was asked in. `items`
 * are the turn's, from what started it. What it writes before it replies is on the way to the
 * reply, or is the reply when it calls no tool for it.
 */
export function staysInThreads(items: readonly AgentTimelineItem[]): boolean {
  const [question, ...rest] = items;
  if (!question || !isThreadQuestion(question)) return false;
  let hasReplied = false;
  let after = "";
  for (const item of rest) {
    if (item.type === "user_message") return false;
    if (item.type === "assistant_message" && hasReplied) after += item.text;
    if (item.type !== "tool_call" || isThreadQuestion(item)) continue;
    if (isThreadReply(item.name)) {
      hasReplied = true;
      after = "";
    } else if (hasReplied) {
      // It went on with other work.
      return false;
    }
  }
  return after.trim().length <= CLOSING_LINE_CHARS;
}

function isThreadQuestion(item: AgentTimelineItem): boolean {
  return item.type === "tool_call" && item.name === "answered_in_thread";
}

function isThreadReply(name: string): boolean {
  return (getPaseoToolLeafName(name) ?? name) === "reply_to_thread";
}
