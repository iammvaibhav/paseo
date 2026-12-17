import { getAssistantReply, type StreamItem } from "@/types/stream";

/** The daemon's timeline cursor; the row's anchor stays in the client. */
interface TimelineBoundaryCursor {
  epoch: string;
  seq: number;
}

export type AssistantTurnForkBoundary =
  | { boundaryCursor: TimelineBoundaryCursor; boundaryMessageId?: string }
  | { boundaryCursor?: undefined; boundaryMessageId: string };

export type StreamNeighborRelation = "above" | "below";

export function resolveAssistantTurnForkBoundary(input: {
  items: readonly StreamItem[];
  startIndex: number;
  supportsTimelineCursor: boolean;
}): AssistantTurnForkBoundary | undefined {
  const reply = getAssistantReply(input.items[input.startIndex]);
  if (!reply) {
    return undefined;
  }
  if (input.supportsTimelineCursor && reply.timelineCursor) {
    return {
      boundaryCursor: { epoch: reply.timelineCursor.epoch, seq: reply.timelineCursor.seq },
      ...(reply.messageId ? { boundaryMessageId: reply.messageId } : {}),
    };
  }
  return reply.messageId ? { boundaryMessageId: reply.messageId } : undefined;
}

/**
 * Walks above the turn start to the preceding user message. When several user
 * messages are consecutive, returns the first of that group so jump-to-prompt
 * lands at the top of the user turn.
 */
export function resolvePrecedingUserMessage(input: {
  items: readonly StreamItem[];
  startIndex: number;
  getNeighborIndex: (index: number, relation: StreamNeighborRelation) => number;
}): Extract<StreamItem, { kind: "user_message" }> | undefined {
  let index = input.getNeighborIndex(input.startIndex, "above");
  let found: Extract<StreamItem, { kind: "user_message" }> | undefined;

  while (index >= 0 && index < input.items.length) {
    const item = input.items[index];
    if (!item) {
      break;
    }
    if (item.kind === "user_message") {
      found = item;
      index = input.getNeighborIndex(index, "above");
      continue;
    }
    if (found) {
      break;
    }
    index = input.getNeighborIndex(index, "above");
  }

  return found;
}
