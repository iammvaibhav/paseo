import type { DocThread, DocThreadAnchor } from "@getpaseo/protocol/doc-threads/types";
import { MAX_QUOTE_CHARS, type QuoteAnchor } from "@/threads/quote-range";

export interface LineRange {
  startLine: number;
  endLine: number;
}

/** Lines to start a thread on, and what of them is selected. */
export interface ThreadLines extends LineRange {
  selected?: DocThreadAnchor["selected"];
}

export function selectedText({ quote, ...around }: QuoteAnchor): ThreadLines["selected"] {
  return { text: quote.slice(0, MAX_QUOTE_CHARS), ...around };
}

export function rangeOf(thread: DocThread): LineRange {
  const { startLine, endLine } = thread.placement ?? thread.anchor;
  return { startLine, endLine };
}

/**
 * Threads shown next to their line: the open ones, and a resolved one the user
 * opened from the list. In file order.
 */
export function visibleThreads(
  threads: readonly DocThread[],
  shownThreadId: string | null,
): DocThread[] {
  return threads
    .filter((thread) => thread.status === "open" || thread.id === shownThreadId)
    .sort((left, right) => rangeOf(left).endLine - rangeOf(right).endLine);
}

export function lineLabel(
  range: LineRange,
  t: (key: string, values: Record<string, number>) => string,
): string {
  return range.startLine === range.endLine
    ? t("fileThreads.line", { line: range.startLine })
    : t("fileThreads.lines", { start: range.startLine, end: range.endLine });
}
