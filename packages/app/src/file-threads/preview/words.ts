import { diffArrays } from "diff";
import type { LineRange } from "../lines";

/** A Markdown source and its preview share their words; the syntax between them is dropped. */
const WORD = /[\p{L}\p{N}]+/gu;
/** Long documents that differ too much are not worth a frozen window. */
const ALIGN_TIMEOUT_MS = 500;
/** Source words between two selected words: a link's address, an image, a comment. */
const MAX_GAP = 40;

export interface SourceWord {
  text: string;
  line: number;
}

export function wordsOf(text: string): string[] {
  return text.match(WORD) ?? [];
}

/** Which words of `text` lie in the passage, the ones it cuts through included. */
export function wordsBetween(
  text: string,
  start: number,
  end: number,
): { first: number; last: number } | null {
  const words = [...text.matchAll(WORD)];
  const first = words.findIndex((word) => word.index + word[0].length > start);
  const last = words.findLastIndex((word) => word.index < end);
  return first >= 0 && first <= last ? { first, last } : null;
}

export function sourceWords(source: string): SourceWord[] {
  return source
    .split("\n")
    .flatMap((line, index) => wordsOf(line).map((text) => ({ text, line: index + 1 })));
}

/**
 * The source line of each word the preview shows, or null for one the source does not have in
 * that place. Null for the whole document when the two could not be aligned in time.
 */
export function alignPreview(
  source: readonly SourceWord[],
  shown: readonly string[],
): Array<number | null> | null {
  const changes = diffArrays(
    source.map((word) => word.text),
    [...shown],
    { timeout: ALIGN_TIMEOUT_MS },
  );
  if (!changes) return null;
  const lines: Array<number | null> = [];
  let at = 0;
  for (const change of changes) {
    for (let index = 0; index < change.count; index += 1) {
      if (change.removed) at += 1;
      else if (change.added) lines.push(null);
      else lines.push(source[at++]!.line);
    }
  }
  return lines;
}

/** The source lines of the shown words `first` to `last`; an unknown word counts as its neighbour. */
export function linesOfWords(
  lines: ReadonlyArray<number | null>,
  first: number,
  last: number,
): LineRange | null {
  const known = lines.slice(first, last + 1).filter((line) => line !== null);
  if (known.length > 0) return { startLine: Math.min(...known), endLine: Math.max(...known) };
  const near =
    lines.slice(0, first).findLast((line) => line !== null) ?? lines.find((line) => line !== null);
  return near ? { startLine: near, endLine: near } : null;
}

/** The shown words of the source lines, or the nearest one to lines that show nothing. */
export function wordsOfLines(
  lines: ReadonlyArray<number | null>,
  range: LineRange,
): { first: number; last: number } | null {
  const isInside = (line: number | null) =>
    line !== null && line >= range.startLine && line <= range.endLine;
  const first = lines.findIndex(isInside);
  if (first >= 0) return { first, last: lines.findLastIndex(isInside) };
  const before = lines.findLastIndex((line) => line !== null && line < range.startLine);
  const near = before >= 0 ? before : lines.findIndex((line) => line !== null);
  return near >= 0 ? { first: near, last: near } : null;
}

/**
 * The source lines of a selection known only by its text. Of several equal passages, the one
 * nearest to `position` (0 to 1) in the document.
 */
export function findSelection(
  source: readonly SourceWord[],
  selected: string,
  position: number,
): LineRange | null {
  const wanted = wordsOf(selected);
  let best: { range: LineRange; found: number; distance: number } | null = null;
  for (let start = 0; start < source.length; start += 1) {
    if (source[start]!.text !== wanted[0]) continue;
    let at = start;
    let found = 1;
    for (const word of wanted.slice(1)) {
      const next = indexWithin(source, word, at + 1);
      if (next < 0) continue;
      at = next;
      found += 1;
    }
    const distance = Math.abs(start / source.length - position);
    if (!best || found > best.found || (found === best.found && distance < best.distance)) {
      best = {
        range: { startLine: source[start]!.line, endLine: source[at]!.line },
        found,
        distance,
      };
    }
  }
  return best?.range ?? null;
}

function indexWithin(source: readonly SourceWord[], word: string, from: number): number {
  const end = Math.min(source.length, from + MAX_GAP);
  for (let index = from; index < end; index += 1) if (source[index]!.text === word) return index;
  return -1;
}
