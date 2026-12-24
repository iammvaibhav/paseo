import { getAssistantReply, type StreamItem, type TimelinePosition } from "@/types/stream";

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
  nextTurnCursor?: TimelinePosition;
}): AssistantTurnForkBoundary | undefined {
  const item = input.items[input.startIndex];
  const messageId = getAssistantReply(item)?.messageId;
  const cursor = item?.timelineCursor;
  if (input.supportsTimelineCursor && cursor) {
    // A row updated in place can stay above the next prompt while its seq advances past it.
    // The daemon accepts only seqEnd, so anchorSeq cannot pin the original snapshot.
    const next = input.nextTurnCursor;
    if (next) {
      const crossesBoundary = next.epoch !== cursor.epoch || cursor.seq >= next.anchorSeq;
      if (crossesBoundary) return undefined;
    }
    return {
      boundaryCursor: { epoch: cursor.epoch, seq: cursor.seq },
      ...(messageId ? { boundaryMessageId: messageId } : {}),
    };
  }
  return messageId ? { boundaryMessageId: messageId } : undefined;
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
