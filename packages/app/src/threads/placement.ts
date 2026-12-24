/** Edges in window coordinates. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const MARGIN_BOX_WIDTH = 340;
/** The marks stand here, between the text and the box. */
export const MARK_LANE = 32;
const EDGE = 12;
const GAP = 8;
/** Below this the box goes to the roomier side of the selection. */
const COMFORTABLE_HEIGHT = 320;

export type BoxPlacement =
  /** Beside the text. `shift` is how far the chat moves left to make room. */
  | { kind: "margin"; left: number; shift: number }
  /** No room beside it: over the chat, under or above the selected text. */
  | { kind: "text" };

/**
 * Beside the text when it fits there with the chat's lines as wide as they are. The chat moves
 * only by what is missing, and never past `gutter`, the space it keeps on its left.
 */
export function resolveBoxPlacement(input: {
  chat: Pick<Box, "left" | "right">;
  /** The chat's text column where it stands when it has not moved. */
  column: Pick<Box, "left" | "right">;
  gutter: number;
}): BoxPlacement {
  const { chat, column, gutter } = input;
  const missing = Math.max(0, column.right + MARK_LANE + MARGIN_BOX_WIDTH + EDGE - chat.right);
  if (missing > column.left - chat.left - gutter) return { kind: "text" };
  return { kind: "margin", left: column.right + MARK_LANE - missing, shift: missing };
}

/** Level with the selection, and inside the chat when the selection is not. */
export function marginBoxTop(input: {
  selectionTop: number;
  height: number;
  chat: Pick<Box, "top" | "bottom">;
}): number {
  return clamp(
    input.selectionTop - EDGE,
    input.chat.top + GAP,
    input.chat.bottom - GAP - input.height,
  );
}

export function chooseTextSide(
  selection: Pick<Box, "top" | "bottom">,
  chat: Pick<Box, "top" | "bottom">,
): "below" | "above" {
  const below = chat.bottom - selection.bottom;
  return below >= COMFORTABLE_HEIGHT || below >= selection.top - chat.top ? "below" : "above";
}

export function textBoxPosition(input: {
  side: "below" | "above";
  selection: Box;
  size: { width: number; height: number };
  chat: Box;
}): { left: number; top: number } {
  const { chat, selection, side, size } = input;
  const top = side === "below" ? selection.bottom + GAP : selection.top - GAP - size.height;
  return {
    left: clamp(selection.left, chat.left + GAP, chat.right - GAP - size.width),
    top: clamp(top, chat.top + GAP, chat.bottom - GAP - size.height),
  };
}

/**
 * Where the button that starts a thread goes: near the end of the selection, and never over the
 * selected text or the pointer. Null when the selection is out of view.
 */
export function placeStartButton(input: {
  /** The selection's rectangles in reading order. */
  selection: readonly Box[];
  size: { width: number; height: number };
  pointer: { x: number; y: number } | null;
  chat: Box;
}): { left: number; top: number } | null {
  const { chat, pointer, size } = input;
  const visible = input.selection.filter((box) => box.bottom > chat.top && box.top < chat.bottom);
  const first = visible[0];
  const last = visible.at(-1);
  if (!first || !last) return null;
  const inside = (left: number) => clamp(left, chat.left + GAP, chat.right - GAP - size.width);
  const below = Math.max(...visible.map((box) => box.bottom)) + GAP;
  const above = Math.min(...visible.map((box) => box.top)) - GAP - size.height;
  const besidePointer = pointer ? pointer.x + POINTER_CLEARANCE : last.right;
  const candidates = [
    { left: inside(last.right - size.width), top: below },
    { left: inside(besidePointer), top: below },
    { left: inside(first.left), top: above },
    { left: inside(besidePointer), top: above },
  ];
  const fits = ({ left, top }: { left: number; top: number }) =>
    top >= chat.top &&
    top + size.height <= chat.bottom &&
    !(
      pointer &&
      pointer.x > left - POINTER_CLEARANCE &&
      pointer.x < left + size.width + POINTER_CLEARANCE &&
      pointer.y > top - POINTER_CLEARANCE &&
      pointer.y < top + size.height + POINTER_CLEARANCE
    );
  // A selection taller than the chat leaves no free place: the shortcut still works.
  return candidates.find(fits) ?? null;
}

const POINTER_CLEARANCE = 12;

/** Moves marks that would overlap down, in order. */
export function spreadMarks(
  tops: ReadonlyMap<string, number>,
  size: number,
): ReadonlyMap<string, number> {
  let next = Number.NEGATIVE_INFINITY;
  const spread = new Map<string, number>();
  for (const [id, top] of [...tops].toSorted((left, right) => left[1] - right[1])) {
    const placed = Math.max(top, next);
    spread.set(id, placed);
    next = placed + size;
  }
  return spread;
}

/** The low bound wins when there is no room for both. */
function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high));
}
