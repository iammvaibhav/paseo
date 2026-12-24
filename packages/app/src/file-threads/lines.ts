import type { DocThread } from "@getpaseo/protocol/doc-threads/types";

export interface LineRange {
  startLine: number;
  endLine: number;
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
