import type { DocThreadSubject } from "@getpaseo/protocol/doc-threads/types";
import type { AgentManager } from "../agent/agent-manager.js";
import type { ProjectedTimelineRow } from "../agent/timeline-projection.js";
import type { ThreadMessage } from "./message-place.js";

/** Rows to look through; a message still being written is among the newest. */
const PAGE_ROWS = 100;

/** The chat message a thread is on, from the agent's timeline. */
export async function findThreadMessage(
  agentManager: Pick<AgentManager, "fetchTimeline">,
  agentId: string,
  { itemId, cursor }: DocThreadSubject,
): Promise<ThreadMessage | null> {
  const { rows, epoch } = await agentManager.fetchTimeline(
    agentId,
    cursor
      ? {
          direction: "before",
          cursor: { epoch: cursor.epoch, seq: cursor.seq + PAGE_ROWS / 2 },
          limit: PAGE_ROWS,
        }
      : { direction: "tail", limit: PAGE_ROWS },
  );
  const row =
    // The position first: a provider can write several rows under one message id.
    (cursor?.epoch === epoch
      ? rows.find(({ seqStart, seqEnd }) => seqStart <= cursor.seq && cursor.seq <= seqEnd)
      : undefined) ?? rows.findLast(({ item }) => holdsId(item, itemId));
  return row ? messageOf(row) : null;
}

/** The app adds `:segment:` to the id of a later row with the same message id. */
function holdsId(item: ProjectedTimelineRow["item"], itemId: string): boolean {
  if (item.type === "user_message") {
    return item.clientMessageId === itemId || item.messageId === itemId;
  }
  if (item.type === "tool_call") return item.callId === itemId;
  return (
    item.type === "assistant_message" &&
    item.messageId !== undefined &&
    (item.messageId === itemId || itemId.startsWith(`${item.messageId}:segment:`))
  );
}

function messageOf({ item, timestamp }: ProjectedTimelineRow): ThreadMessage | null {
  switch (item.type) {
    case "assistant_message":
      return { author: "agent", writtenAt: timestamp, text: item.text };
    case "user_message":
      return { author: "user", writtenAt: timestamp, text: item.text };
    // Messages of other agents and services stand in the chat as calls.
    case "tool_call":
      return item.detail.type === "plain_text" && item.detail.text
        ? { author: "other", writtenAt: timestamp, text: item.detail.text }
        : null;
    default:
      return null;
  }
}
