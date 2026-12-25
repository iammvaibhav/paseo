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
 * selected text, the pointer or an open thread. Null when there is no such place in view.
 */
export function placeStartButton(input: {
  /** The selection's rectangles in reading order. */
  selection: readonly Box[];
  size: { width: number; height: number };
  pointer: { x: number; y: number } | null;
  /** The open threads. */
  boxes: readonly Box[];
  chat: Box;
}): { left: number; top: number } | null {
  const { boxes, chat, pointer, size } = input;
  const visible = input.selection.filter(
    (line) => line.bottom > chat.top && line.top < chat.bottom,
  );
  const first = visible[0];
  const last = visible.at(-1);
  if (!first || !last) return null;
  const inside = (left: number) => clamp(left, chat.left + GAP, chat.right - GAP - size.width);
  const below = Math.max(...visible.map((line) => line.bottom)) + GAP;
  const above = Math.min(...visible.map((line) => line.top)) - GAP - size.height;
  const besidePointer = pointer ? pointer.x + POINTER_CLEARANCE : last.right;
  const candidates = [
    { left: inside(last.right - size.width), top: below },
    { left: inside(besidePointer), top: below },
    { left: inside(first.left), top: above },
    { left: inside(besidePointer), top: above },
    ...boxes.flatMap(({ left }) =>
      [below, above].map((top) => ({ left: inside(left - GAP - size.width), top })),
    ),
  ];
  const fits = ({ left, top }: { left: number; top: number }) =>
    top >= chat.top &&
    top + size.height <= chat.bottom &&
    !boxes.some(
      (box) =>
        left < box.right &&
        left + size.width > box.left &&
        top < box.bottom &&
        top + size.height > box.top,
    ) &&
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
