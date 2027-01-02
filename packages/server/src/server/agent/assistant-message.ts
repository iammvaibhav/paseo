import {
  isThreadClosing,
  isThreadQuestion,
  isThreadReplyTool,
} from "@getpaseo/protocol/doc-threads/closing";
import { continuesAssistantReply } from "@getpaseo/protocol/timeline-turn";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { isVoiceMirrorItem } from "./voice-mirror.js";

type MessageRow = Pick<AgentTimelineRow, "item" | "turnId">;
type AssistantMessage = Extract<AgentTimelineItem, { type: "assistant_message" }>;

/** Applies to replayed history as well. */
export function continuesAssistantMessage(previous: MessageRow, next: MessageRow): boolean {
  return (
    previous.item.type === "assistant_message" &&
    next.item.type === "assistant_message" &&
    // A live voice reply never merges with the agent's own chunks, nor the reverse.
    isVoiceMirrorItem(previous.item) === isVoiceMirrorItem(next.item) &&
    continuesAssistantReply(
      { turnId: previous.turnId, messageId: previous.item.messageId },
      { turnId: next.turnId, messageId: next.item.messageId },
    )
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
 * The word that ends a turn after a side thread's question is not what the agent has to say either.
 * What it said before that in the same turn is; when that is nothing, there is no message.
 */
export function readLastAssistantMessage<Row extends MessageRow>(
  newestFirst: Iterable<Row>,
  readText: (row: Row, item: AssistantMessage) => string = (_row, item) => item.text,
): string | null {
  const rows = new RowReader(newestFirst);
  const newest = readMessage(rows, readText);
  for (let message = newest; message; message = readMessage(rows, readText)) {
    if (message.turnId !== newest?.turnId) return null;
    if (!isThreadClosing(message.text)) return message.text;
    const before = readBackToThread(rows, message.turnId, readText);
    if (!before) return message.text;
    if (before.said !== null) return before.said;
  }
  return null;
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

/**
 * Reads back to the question of a side thread that the agent has answered in this turn, and says
 * what the agent wrote since. Null when there is none: the word is the agent's own then.
 */
function readBackToThread<Row extends MessageRow>(
  rows: RowReader<Row>,
  turnId: string | undefined,
  readText: (row: Row, item: AssistantMessage) => string,
): { said: string | null } | null {
  let said: string | null = null;
  let hasReplied = false;
  while (rows.current && rows.current.turnId === turnId) {
    const { item } = rows.current;
    if (item.type === "user_message") return null;
    if (item.type === "tool_call" && item.name === "agent_message") return null;
    if (item.type === "assistant_message") {
      const text = readMessage(rows, readText)?.text ?? "";
      if (!isThreadClosing(text)) said ??= text;
      continue;
    }
    if (item.type === "tool_call") {
      if (isThreadReplyTool(item.name)) hasReplied = true;
      // Without a reply the daemon puts the last message in the thread. One on an artifact is
      // answered there.
      if (isThreadQuestion(item) && (hasReplied || item.metadata?.artifact)) {
        rows.advance();
        return { said };
      }
    }
    rows.advance();
  }
  return null;
}
