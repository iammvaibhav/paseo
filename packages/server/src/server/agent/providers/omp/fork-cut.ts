import type { TimelineProjectionEntry } from "../../timeline-projection.js";
import type { OmpSessionEntry } from "./session-descriptor.js";

export interface OmpForkCut {
  /** Last session entry the fork copies; null copies the session up to now. */
  throughEntryId: string | null;
  /** What the chat shows up to the fork point and omp has not written to its session yet. */
  unwritten: TimelineProjectionEntry[];
}

// Entries that put something into the model's context. Others record state of what they follow.
const CONTEXT_ENTRY_TYPES = new Set(["message", "custom_message", "compaction", "branch_summary"]);

/**
 * Finds a place of the chat in omp's session by the ids both hold. Counting prompts does not work:
 * omp stores messages from agents, threads and schedules as prompts, the chat shows them as cards,
 * and a steered prompt has its row in the chat before omp takes it into the session.
 *
 * Returns null when the session holds nothing of the chat.
 */
export function resolveOmpForkCut(input: {
  chain: readonly OmpSessionEntry[];
  rows: readonly TimelineProjectionEntry[];
  /** Index in `rows` of the item the fork ends at; null forks up to now. */
  boundaryIndex: number | null;
}): OmpForkCut | null {
  const { chain, rows, boundaryIndex } = input;
  const positions = indexSessionIds(chain);
  const positionOf = (row: TimelineProjectionEntry) => findRow(positions, row);

  const boundary = boundaryIndex === null ? null : rows[boundaryIndex]!;
  const held = boundary ? rows.filter((row) => row.seqEnd <= boundary.seqEnd) : rows;
  let last = -1;
  let lastRow = -1;
  let lastUserRow = -1;
  held.forEach((row, index) => {
    const position = positionOf(row);
    if (position === undefined) return;
    last = Math.max(last, position);
    lastRow = index;
    if (row.item.type === "user_message") lastUserRow = index;
  });
  if (last < 0) return null;

  // Not every provider names its answers. When the session has one after the last item found, that
  // is the answer the chat shows there.
  const hasLaterAnswer = chain.slice(last + 1).some((entry) => isMessageOf(entry, "assistant"));
  const unwritten = held.filter((row, index) => {
    if (row.rejected || positionOf(row) !== undefined) return false;
    return row.item.type === "user_message"
      ? index > lastUserRow
      : index > lastRow && !hasLaterAnswer;
  });
  if (!boundary) return { throughEntryId: null, unwritten };

  let end = last;
  if (positionOf(boundary) === undefined) {
    // Thoughts and to-do lists have no id. Copy up to the user's next message, not less.
    const next = rows
      .slice(boundaryIndex! + 1)
      .filter((row) => row.item.type === "user_message")
      .map(positionOf)
      .find((position) => position !== undefined && position > last);
    end = (next ?? chain.length) - 1;
  } else {
    for (const entry of chain.slice(last + 1)) {
      const isContext = CONTEXT_ENTRY_TYPES.has(entry.type ?? "");
      if (isContext && !isMessageOf(entry, "toolResult")) break;
      end += 1;
    }
  }
  return { throughEntryId: chain[end]!.id ?? null, unwritten };
}

function indexSessionIds(chain: readonly OmpSessionEntry[]): Map<string, number> {
  const positions = new Map<string, number>();
  chain.forEach((entry, index) => {
    // Read field by field: a content block Paseo does not know must not hide the message's ids.
    const { responseId, toolCallId, content } = entry.message ?? {};
    const blocks: unknown[] = Array.isArray(content) ? content : [];
    const callIds = blocks
      .filter((block) => typeof block === "object" && block !== null)
      .map((block) =>
        Reflect.get(block, "type") === "toolCall" ? Reflect.get(block, "id") : null,
      );
    for (const id of [entry.id, responseId, toolCallId, ...callIds]) {
      if (typeof id === "string" && id) positions.set(id, index);
    }
  });
  return positions;
}

function findRow(
  positions: ReadonlyMap<string, number>,
  row: TimelineProjectionEntry,
): number | undefined {
  const { item } = row;
  if (item.type === "tool_call") return positions.get(item.callId);
  if (item.type !== "user_message" && item.type !== "assistant_message") return undefined;
  const native = row.providerMessageId ? positions.get(row.providerMessageId) : undefined;
  return native ?? (item.messageId ? positions.get(item.messageId) : undefined);
}

function isMessageOf(entry: OmpSessionEntry, role: string): boolean {
  return entry.type === "message" && entry.message?.role === role;
}
