import type { StreamItem } from "@/types/stream";
import { SPACING } from "@/styles/theme";
import { clientMessageLine } from "./client-message/model";
import { voiceTaskRequest } from "./voice-call/model";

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
/** A one-line row: the agent's work, the summary of a folded turn, a voice call or a folded prompt. */
const isWorkItem = (item?: StreamItem | null) =>
  item?.kind === "tool_call" ||
  item?.kind === "thought" ||
  item?.kind === "todo_list" ||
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
