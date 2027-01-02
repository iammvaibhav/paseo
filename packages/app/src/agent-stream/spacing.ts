import type { StreamItem } from "@/types/stream";
import { SPACING } from "@/styles/theme";
import { clientMessageLine } from "./client-message/model";
import { voiceTaskRequest } from "./voice-call/model";
import { turnSource } from "./turn-membership";

export function getAssistantMessageSpacing(params: {
  item: StreamItem;
  hasFooterBelow?: boolean;
}): "default" | "compactBottom" {
  return params.item.kind === "assistant_message" && params.hasFooterBelow
    ? "compactBottom"
    : "default";
}

/** A prompt shown as one line: a task sent by voice, or a message from a client. */
const isFoldedPrompt = (item?: StreamItem | null) =>
  Boolean(item && (voiceTaskRequest(item) !== null || clientMessageLine(item)));
const isUserMessageItem = (item?: StreamItem | null) =>
  item?.kind === "user_message" && !isFoldedPrompt(item);
/**
 * A plugin row that replaced a tool call, thought, or todo list stays in the tool sequence.
 * Replaced replies and prompts do not take their gaps from the source: native ones also pad
 * themselves, and plugin rows have no padding of their own.
 */
export function isToolSequenceItem(item?: StreamItem | null): boolean {
  if (!item) return false;
  const { kind } = turnSource(item);
  return kind === "tool_call" || kind === "thought" || kind === "todo_list";
}

/** A row of the agent's work, including the summary row that stands in for a folded turn's. */
const isWorkItem = (item?: StreamItem | null) =>
  isToolSequenceItem(item) ||
  item?.kind === "turn_summary" ||
  item?.kind === "voice_call" ||
  isFoldedPrompt(item);

export function getGapBetweenStreamItems(
  item: StreamItem | null,
  belowItem: StreamItem | null,
): number {
  if (!item || !belowItem) {
    return 0;
  }

  if (isUserMessageItem(item) && isUserMessageItem(belowItem)) {
    return SPACING[1];
  }
  if (isUserMessageItem(item)) {
    return SPACING[4];
  }
  if (isWorkItem(item) && isWorkItem(belowItem)) {
    return 0;
  }
  if (item.kind === "assistant_message" && isWorkItem(belowItem)) {
    return SPACING[1];
  }
  if (isWorkItem(item) && belowItem.kind === "assistant_message") {
    return SPACING[1];
  }
  return SPACING[4];
}
