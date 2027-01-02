import { laneHeight } from "./composer-lane.web";
import type { Box } from "./placement";

/** The part of the window a chat's scroll container shows its text in, without its scrollbar. */
export function chatEdges(scroller: HTMLElement): Box {
  const { left, top, bottom } = scroller.getBoundingClientRect();
  return { left, top, bottom: bottom - laneHeight(scroller), right: left + scroller.clientWidth };
}

const MAX_DEPTH = 8;

/**
 * The text column where it stands when the chat has not moved aside: measured against the rows,
 * which move with it.
 */
export function columnEdges(rows: HTMLElement, chatLeft: number): Pick<Box, "left" | "right"> {
  const row = rows.querySelector<HTMLElement>("[data-message-id]") ?? rows;
  // The width limit is on a wrapper inside the row.
  let column: Element = row;
  for (let depth = 0, next: Element | null = row; next && depth < MAX_DEPTH; depth += 1) {
    if (getComputedStyle(next).maxWidth.endsWith("px")) {
      column = next;
      break;
    }
    next = next.firstElementChild;
  }
  const rect = column.getBoundingClientRect();
  const left = chatLeft + rect.left - rows.getBoundingClientRect().left;
  return { left, right: left + rect.width };
}
