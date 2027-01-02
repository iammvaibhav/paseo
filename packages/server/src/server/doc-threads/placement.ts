import type { DocThreadAnchor, DocThreadPlacement } from "@getpaseo/protocol/doc-threads/types";

/** Lines of file text kept on each side of a quote, to tell equal quotes apart. */
const CONTEXT_LINES = 3;
const MAX_CONTEXT_CHARS = 2000;
/** A quote shorter than this ("}", "return") says nothing about its place without its context. */
const MIN_DISTINCT_CHARS = 8;

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** The anchor's lines. A trailing newline in the quote belongs to its last line. */
function quoteLines(quote: string): string[] {
  return splitLines(quote.replace(/\r?\n$/, ""));
}

/** Fills in the surrounding text the client did not send. */
export function withContext(anchor: DocThreadAnchor, text: string): DocThreadAnchor {
  if (anchor.before !== undefined && anchor.after !== undefined) return anchor;
  const lines = splitLines(text);
  const start = anchor.startLine - 1;
  const before = lines.slice(Math.max(0, start - CONTEXT_LINES), start).join("\n");
  const after = lines.slice(anchor.endLine, anchor.endLine + CONTEXT_LINES).join("\n");
  return {
    ...anchor,
    before: anchor.before ?? before.slice(-MAX_CONTEXT_CHARS),
    after: anchor.after ?? after.slice(0, MAX_CONTEXT_CHARS),
  };
}

/**
 * Finds the anchor in the current text. Lines above it may have been added or
 * removed and the block re-indented; an edit to the quoted lines themselves
 * makes it outdated, because the comment was about what they said.
 */
export function placeAnchor(anchor: DocThreadAnchor, text: string): DocThreadPlacement {
  const lines = splitLines(text);
  const quote = quoteLines(anchor.quote);
  const starts =
    nonEmpty(matchingLines(lines, quote, (line, wanted) => line === wanted)) ??
    nonEmpty(matchingLines(lines, quote, (line, wanted) => line.trim() === wanted.trim())) ??
    // An agent may quote part of a line.
    matchingLines(
      lines,
      quote,
      (line, wanted) => line.includes(wanted.trim()) && wanted.trim() !== "",
    );
  const context = contextLines(anchor);
  const best = closestMatch({ anchor, context, lines, starts });
  if (best === null || !isConvincing(anchor, context, best)) {
    // The quoted lines are gone. What surrounded them says where they were.
    const everywhere = lines.map((_line, start) => start);
    const place = closestMatch({ anchor, context, lines, starts: everywhere });
    const startLine =
      place && place.shared > 0 ? place.start + 1 : Math.min(anchor.startLine, lines.length);
    return {
      startLine,
      endLine: Math.min(startLine + quote.length - 1, lines.length),
      outdated: true,
    };
  }
  return { startLine: best.start + 1, endLine: best.start + quote.length, outdated: false };
}

function nonEmpty(starts: number[]): number[] | null {
  return starts.length > 0 ? starts : null;
}

function matchingLines(
  lines: readonly string[],
  quote: readonly string[],
  matches: (line: string, wanted: string) => boolean,
): number[] {
  const starts: number[] = [];
  for (let start = 0; start + quote.length <= lines.length; start += 1) {
    if (quote.every((wanted, offset) => matches(lines[start + offset]!, wanted)))
      starts.push(start);
  }
  return starts;
}

interface Context {
  before: string[];
  after: string[];
}

function contextLines(anchor: DocThreadAnchor): Context {
  const trimmed = (text: string | undefined) =>
    text ? splitLines(text).map((line) => line.trim()) : [];
  return { before: trimmed(anchor.before), after: trimmed(anchor.after) };
}

interface Match {
  start: number;
  /** Context lines still around it. */
  shared: number;
}

function closestMatch(input: {
  anchor: DocThreadAnchor;
  context: Context;
  lines: readonly string[];
  starts: readonly number[];
}): Match | null {
  const { anchor, context, lines, starts } = input;
  const height = quoteLines(anchor.quote).length;
  let best: (Match & { distance: number }) | null = null;
  for (const start of starts) {
    const shared = sharedContext(lines, start, height, context);
    const distance = Math.abs(start - (anchor.startLine - 1));
    if (!best || shared > best.shared || (shared === best.shared && distance < best.distance)) {
      best = { start, shared, distance };
    }
  }
  return best;
}

function isConvincing(anchor: DocThreadAnchor, context: Context, match: Match): boolean {
  const distinct = anchor.quote.replace(/\s+/g, "").length >= MIN_DISTINCT_CHARS;
  const hasContext = context.before.some(Boolean) || context.after.some(Boolean);
  return distinct || !hasContext || match.shared > 0;
}

/** How many non-blank context lines directly above and below the match are still there. */
function sharedContext(
  lines: readonly string[],
  start: number,
  height: number,
  { before, after }: Context,
): number {
  let shared = 0;
  for (let offset = 1; offset <= before.length; offset += 1) {
    const wanted = before[before.length - offset];
    if (wanted && lines[start - offset]?.trim() === wanted) shared += 1;
  }
  for (let offset = 0; offset < after.length; offset += 1) {
    if (after[offset] && lines[start + height + offset]?.trim() === after[offset]) shared += 1;
  }
  return shared;
}
