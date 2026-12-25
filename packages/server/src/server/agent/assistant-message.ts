import { isThreadClosing, isThreadReplyTool } from "@getpaseo/protocol/doc-threads/closing";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { isVoiceMirrorItem } from "./voice-mirror.js";

type MessageRow = Pick<AgentTimelineRow, "item" | "turnId">;
type AssistantMessage = Extract<AgentTimelineItem, { type: "assistant_message" }>;

/** A turn or message ID change starts a new reply, including in replayed history. */
export function continuesAssistantMessage(previous: MessageRow, next: MessageRow): boolean {
  return (
    previous.item.type === "assistant_message" &&
    next.item.type === "assistant_message" &&
    // A live voice reply never merges with the agent's own chunks, nor the reverse.
    isVoiceMirrorItem(previous.item) === isVoiceMirrorItem(next.item) &&
    previous.turnId === next.turnId &&
    (next.item.messageId === undefined || next.item.messageId === previous.item.messageId)
  );
}

export function lastAssistantMessageText(
  rows: readonly MessageRow[],
  turnId?: string,
): string | null {
  function* newestFirst() {
    const start =
      turnId === undefined
        ? rows.length - 1
        : rows.findLastIndex(
            (row) => row.turnId === turnId && row.item.type === "assistant_message",
          );
    for (let index = start; index >= 0; index--) yield rows[index];
  }
  return readLastAssistantMessage(newestFirst());
}

/**
 * The row order lets durable backends load text only for chunks in the selected reply. Live voice
 * rows are not the agent's words: they are skipped, and do not interrupt a reply.
 *
 * The word that closes an answer in a side thread is not what the agent has to say either. When a
 * question reached it at the end of its work, the message before that is.
 */
export function readLastAssistantMessage<Row extends MessageRow>(
  newestFirst: Iterable<Row>,
  readText: (row: Row, item: AssistantMessage) => string = (_row, item) => item.text,
): string | null {
  const rows = new RowReader(newestFirst);
  let newest: ReadMessage | null = null;
  for (;;) {
    const message = readMessage(rows, readText);
    if (!message || (newest && message.turnId !== newest.turnId)) return newest?.text ?? null;
    if (!isThreadClosing(message.text) || !isAfterThreadReply(rows, message)) return message.text;
    newest ??= message;
  }
}

interface ReadMessage {
  text: string;
  turnId: string | undefined;
}

/** Rows one at a time, without the live voice ones. */
class RowReader<Row extends MessageRow> {
  private readonly rows: Iterator<Row>;
  current: Row | undefined;

  constructor(rows: Iterable<Row>) {
    this.rows = rows[Symbol.iterator]();
    this.advance();
  }

  advance(): void {
    do {
      const { done, value } = this.rows.next();
      this.current = done ? undefined : value;
    } while (this.current && isVoiceMirrorItem(this.current.item));
  }
}

/** Reads the next assistant message, and stops at the row before it. */
function readMessage<Row extends MessageRow>(
  rows: RowReader<Row>,
  readText: (row: Row, item: AssistantMessage) => string,
): ReadMessage | null {
  const chunks: string[] = [];
  let next: { item: AssistantMessage; turnId: string | undefined } | undefined;
  for (; rows.current; rows.advance()) {
    const { item, turnId } = rows.current;
    if (next && !continuesAssistantMessage(rows.current, next)) {
      // A notice can interrupt a stream. Only a matching message ID can join chunks across it.
      if (
        item.type === "notification" &&
        next.item.messageId !== undefined &&
        (turnId === undefined || turnId === next.turnId)
      ) {
        continue;
      }
      break;
    }
    if (item.type === "assistant_message") {
      chunks.push(readText(rows.current, item));
      next = { item, turnId };
    }
  }
  return next ? { text: chunks.toReversed().join(""), turnId: next.turnId } : null;
}

function isAfterThreadReply(rows: RowReader<MessageRow>, { turnId }: ReadMessage): boolean {
  while (rows.current?.item.type === "reasoning" || rows.current?.item.type === "notification") {
    rows.advance();
  }
  const { current } = rows;
  return (
    current?.turnId === turnId &&
    current?.item.type === "tool_call" &&
    isThreadReplyTool(current.item.name)
  );
}
