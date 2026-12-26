import type { DocThreadAnchor } from "@getpaseo/protocol/doc-threads/types";

/** Stand around the selected part of an excerpt. */
export const SELECTED_START = "⟦";
export const SELECTED_END = "⟧";
const MAX_EXCERPT_CHARS = 600;
/** Of a long selection only its two ends are shown: the quote above the excerpt has all of it. */
const MAX_SELECTED_CHARS = 240;
/** Clients keep at least this much text on each side, so a side this long was cut somewhere. */
const CLIENT_CONTEXT_CHARS = 64;

const NOT_SPACE = /\S/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

export interface Span {
  start: number;
  end: number;
}

/** A selected passage with the text a client saw around it. */
export interface SelectedPassage {
  text: string;
  before?: string;
  after?: string;
}

/** Text for an excerpt, in which a selection is found by what a reader sees of it. */
export class ExcerptText {
  text = "";
  /** What was added for the agent, such as line numbers: no part of the selected text. */
  private readonly added: Span[] = [];

  append(text: string): void {
    // One character for one, so that positions stay.
    this.text += text.replaceAll(SELECTED_START, "[").replaceAll(SELECTED_END, "]");
  }

  appendAdded(text: string): void {
    this.added.push({ start: this.text.length, end: this.text.length + text.length });
    this.append(text);
  }

  /**
   * Where the passage is, and how often its text occurs. Whitespace and, if need be, everything
   * but letters and digits is ignored, because a client reports rendered text. Of several equal
   * passages, the one whose surroundings match best.
   */
  find(passage: SelectedPassage): (Span & { match: number; matches: number }) | null {
    const letters = this.characters(LETTER_OR_DIGIT);
    const before = keep(passage.before ?? "", LETTER_OR_DIGIT);
    const after = keep(passage.after ?? "", LETTER_OR_DIGIT);
    for (const pattern of [NOT_SPACE, LETTER_OR_DIGIT]) {
      const wanted = keep(passage.text, pattern);
      if (!wanted) continue;
      const { text, offsets } = this.characters(pattern);
      let best: (Span & { score: number }) | null = null;
      const starts: number[] = [];
      for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
        const start = offsets[at]!;
        const end = offsets[at + wanted.length - 1]! + 1;
        if (this.isWhole(start, end)) starts.push(start);
        const score =
          commonSuffix(letters.text.slice(0, countBelow(letters.offsets, start)), before) +
          commonPrefix(letters.text.slice(countBelow(letters.offsets, end)), after);
        if (!best || score > best.score) best = { start, end, score };
      }
      if (!best) continue;
      const { start, end } = best;
      return { start, end, match: starts.indexOf(start) + 1, matches: starts.length };
    }
    return null;
  }

  /** Not a part of a longer word. */
  private isWhole(start: number, end: number): boolean {
    const joins = (at: number) =>
      LETTER_OR_DIGIT.test(this.text[at - 1] ?? "") && LETTER_OR_DIGIT.test(this.text[at] ?? "");
    return !joins(start) && !joins(end);
  }

  private characters(pattern: RegExp): { text: string; offsets: number[] } {
    let text = "";
    const offsets: number[] = [];
    let offset = 0;
    let next = 0;
    for (const character of this.text) {
      while (this.added[next] && this.added[next]!.end <= offset) next += 1;
      const isAdded = (this.added[next]?.start ?? Infinity) <= offset;
      if (!isAdded && pattern.test(character)) {
        text += character;
        for (let unit = 0; unit < character.length; unit += 1) offsets.push(offset + unit);
      }
      offset += character.length;
    }
    return { text, offsets };
  }
}

/** `around` with the selected part of it marked, cut to a length that fits a prompt. */
export function markSelected(text: string, around: Span, selected: Span): string {
  const passage = text.slice(selected.start, selected.end);
  const shown =
    passage.length > MAX_SELECTED_CHARS
      ? `${keepStart(passage, MAX_SELECTED_CHARS / 2)} ${keepEnd(passage, MAX_SELECTED_CHARS / 2)}`
      : passage;
  const before = text.slice(around.start, selected.start);
  const after = text.slice(selected.end, around.end);
  const room = MAX_EXCERPT_CHARS - shown.length;
  const half = Math.floor(room / 2);
  return [
    keepEnd(before, Math.max(half, room - after.length)),
    SELECTED_START,
    shown,
    SELECTED_END,
    keepStart(after, Math.max(half, room - before.length)),
  ].join("");
}

/** The numbered lines of a file thread and up to three on each side, as they were at its start. */
export function fileExcerpt(anchor: DocThreadAnchor): string {
  const before = anchor.before ? anchor.before.split(/\r?\n/) : [];
  const quote = anchor.quote.replace(/\r?\n$/, "").split(/\r?\n/);
  const after = anchor.after ? anchor.after.split(/\r?\n/) : [];
  const excerpt = new ExcerptText();
  const appendLines = (lines: readonly string[], first: number) => {
    for (const [index, line] of lines.entries()) {
      excerpt.appendAdded(`${excerpt.text ? "\n" : ""}${first + index} | `);
      excerpt.append(line);
    }
  };
  appendLines(before, anchor.startLine - before.length);
  // The selection is looked for in its own lines only.
  const quoted = new ExcerptText();
  for (const [index, line] of quote.entries()) {
    if (index > 0) quoted.appendAdded(`\n${anchor.startLine + index} | `);
    quoted.append(line);
  }
  excerpt.appendAdded(`${excerpt.text ? "\n" : ""}${anchor.startLine} | `);
  const start = excerpt.text.length;
  excerpt.text += quoted.text;
  const lines = { start, end: excerpt.text.length };
  appendLines(after, anchor.endLine + 1);
  const found = anchor.selected && quoted.find(anchor.selected);
  const selected = found ? { start: start + found.start, end: start + found.end } : lines;
  return markSelected(excerpt.text, { start: 0, end: excerpt.text.length }, selected);
}

/** What a client saved around a selection: all there is for a page and for an old thread. */
export function savedExcerpt({ quote, before = "", after = "" }: DocThreadAnchor): string | null {
  if (!before.trim() && !after.trim()) return null;
  const excerpt = new ExcerptText();
  const add = (text: string) => excerpt.append(text.replace(/\s+/g, " "));
  add(before.length < CLIENT_CONTEXT_CHARS ? before : `…${before.replace(/^\S*\s/, "")}`);
  const start = excerpt.text.length;
  add(quote);
  const end = excerpt.text.length;
  add(after.length < CLIENT_CONTEXT_CHARS ? after : `${after.replace(/\s\S*$/, "")}…`);
  return markSelected(excerpt.text, { start: 0, end: excerpt.text.length }, { start, end });
}

function keep(text: string, pattern: RegExp): string {
  return [...text].filter((character) => pattern.test(character)).join("");
}

function countBelow(offsets: readonly number[], limit: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsets[middle]! < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

function commonSuffix(left: string, right: string): number {
  let length = 0;
  while (length < right.length && left.at(-1 - length) === right.at(-1 - length)) length += 1;
  return length;
}

function commonPrefix(left: string, right: string): number {
  let length = 0;
  while (length < right.length && left[length] === right[length]) length += 1;
  return length;
}

/** The last `room` characters, from the start of a word. */
export function keepEnd(text: string, room: number): string {
  if (text.length <= room) return text;
  const kept = text.slice(-room);
  const word = kept.search(/\s\S/) + 1;
  return `…${kept.slice(word).replace(/^[\uDC00-\uDFFF]/, "")}`;
}

/** The first `room` characters, up to the end of a word. */
export function keepStart(text: string, room: number): string {
  if (text.length <= room) return text;
  const kept = text.slice(0, room);
  const cut = kept.replace(/\s+\S*$/, "");
  return `${(cut || kept).replace(/[\uD800-\uDBFF]$/, "")}…`;
}
