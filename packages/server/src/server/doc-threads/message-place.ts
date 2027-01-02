import { createRequire } from "node:module";
import type { MarkdownIt, Token } from "markdown-it";
import { z } from "zod";
import { ExcerptText, keepStart, markSelected, type SelectedPassage } from "./excerpt.js";

const require = createRequire(import.meta.url);
let markdown: MarkdownIt | undefined;
/** A selection this short says little without the lines around it. */
const SHORT_SELECTION_CHARS = 80;
const MAX_NAME_CHARS = 100;

/** Where in which message a selection was made, as saved with its thread. */
export const MessagePlaceSchema = z.object({
  author: z.enum(["agent", "user", "other"]),
  writtenAt: z.string(),
  /** Missing when the selection is not in the message's text, e.g. in a formula. */
  passage: z
    .object({
      /** The lines around the selection, with the selection marked. */
      excerpt: z.string(),
      kind: z.enum(["text", "code", "table", "quote"]),
      heading: z.string().optional(),
      /** The heading of the table column. */
      column: z.string().optional(),
      /** Which of several equal passages it is. */
      match: z.object({ number: z.number(), of: z.number() }).optional(),
    })
    .optional(),
});
export type MessagePlace = z.infer<typeof MessagePlaceSchema>;

export interface ThreadMessage {
  author: MessagePlace["author"];
  writtenAt: string;
  text: string;
}

export function placeInMessage(message: ThreadMessage, selected: SelectedPassage): MessagePlace {
  const passage = findPassage(message.text, selected);
  return {
    author: message.author,
    writtenAt: message.writtenAt,
    ...(passage ? { passage } : {}),
  };
}

function findPassage(source: string, selected: SelectedPassage): MessagePlace["passage"] | null {
  const { shown, lines } = readMessage(source);
  const found = shown.find(selected);
  if (!found) return null;
  const first = lines.findLastIndex((line) => line.start <= found.start);
  const last = lines.findLastIndex((line) => line.start < found.end);
  const line = lines[first]!;
  const reach = found.end - found.start <= SHORT_SELECTION_CHARS ? 1 : 0;
  const around = {
    start: lines[Math.max(0, first - reach)]!.start,
    end: lines[Math.min(lines.length - 1, last + reach)]!.end,
  };
  const column = line.cells.findLast((cell) => cell.start <= found.start)?.column;
  return {
    excerpt: markSelected(shown.text, around, found),
    kind: line.kind,
    ...(line.heading ? { heading: shortName(line.heading) } : {}),
    ...(column ? { column: shortName(column) } : {}),
    ...(found.match > 0 && found.matches > 1
      ? { match: { number: found.match, of: found.matches } }
      : {}),
  };
}

function shortName(text: string): string {
  return keepStart(text.replace(/\s+/g, " ").trim(), MAX_NAME_CHARS);
}

interface Line {
  start: number;
  end: number;
  kind: "text" | "code" | "table" | "quote";
  heading: string;
  cells: Array<{ start: number; column: string }>;
}

/** What the message shows: a line per paragraph, list item, table row and line of code. */
function readMessage(source: string): { shown: ExcerptText; lines: Line[] } {
  const reader = new MessageReader();
  if (!markdown) {
    const Parser = require("markdown-it") as typeof MarkdownIt;
    markdown = new Parser({ html: false });
  }
  for (const token of markdown.parse(source, {})) reader.read(token);
  return reader;
}

class MessageReader {
  readonly shown = new ExcerptText();
  readonly lines: Line[] = [];
  /** The next number of each open list; null for one with bullets. */
  private readonly lists: Array<number | null> = [];
  private quotes = 0;
  private heading = "";
  /** The bullet or number of a list item that has no text yet. */
  private marker = "";
  private columns: string[] = [];
  private isTableHead = false;
  private row: Line | null = null;

  read(token: Token): void {
    switch (token.type) {
      case "blockquote_open":
      case "blockquote_close":
        this.quotes += token.nesting;
        break;
      case "bullet_list_open":
        this.lists.push(null);
        break;
      case "ordered_list_open":
        this.lists.push(Number(token.attrGet("start") ?? 1));
        break;
      case "bullet_list_close":
      case "ordered_list_close":
        this.lists.pop();
        break;
      case "list_item_open":
        this.startItem();
        break;
      case "thead_open":
        this.columns = [];
        this.isTableHead = true;
        break;
      case "thead_close":
        this.isTableHead = false;
        break;
      case "tr_open":
        this.row = this.startLine("table");
        break;
      case "tr_close":
        this.row = null;
        break;
      case "fence":
      case "code_block":
        for (const line of token.content.replace(/\n$/, "").split("\n")) {
          this.append(this.startLine("code"), line);
        }
        break;
      case "inline":
        this.readText(inlineText(token.children ?? []));
        break;
      case "heading_close": {
        const { start, end } = this.lines.at(-1)!;
        this.heading = this.shown.text.slice(start, end);
        break;
      }
    }
  }

  private startItem(): void {
    const number = this.lists.at(-1) ?? null;
    if (number !== null) this.lists[this.lists.length - 1] = number + 1;
    this.marker = `${"  ".repeat(this.lists.length - 1)}${number === null ? "-" : `${number}.`} `;
  }

  private startLine(kind: Line["kind"]): Line {
    if (this.lines.length > 0) this.shown.appendAdded("\n");
    const start = this.shown.text.length;
    if (this.marker) this.shown.appendAdded(this.marker);
    this.marker = "";
    const line = { start, end: this.shown.text.length, kind, heading: this.heading, cells: [] };
    this.lines.push(line);
    return line;
  }

  private append(line: Line, text: string): void {
    this.shown.append(text);
    line.end = this.shown.text.length;
  }

  private readText(text: string): void {
    const { row } = this;
    if (!row) {
      this.append(this.startLine(this.quotes > 0 ? "quote" : "text"), text);
      return;
    }
    const number = row.cells.length;
    if (number > 0) this.shown.appendAdded(" | ");
    row.cells.push({ start: this.shown.text.length, column: this.columns[number] ?? "" });
    this.append(row, text);
    if (this.isTableHead) this.columns.push(text);
  }
}

function inlineText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === "softbreak" || token.type === "hardbreak") return " ";
      return token.type === "text" || token.type === "code_inline" ? token.content : "";
    })
    .join("");
}
