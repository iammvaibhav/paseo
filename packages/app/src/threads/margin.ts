/** An open box in the margin. Positions count from the top of the chat's content. */
export interface MarginBox {
  key: string;
  /** Where its text is. Null while that is not in the document. */
  anchor: { top: number; left: number } | null;
  height: number;
}

/** Between two boxes, and between a box and the edge it must not cross. */
export const MARGIN_GAP = 8;
/** The line of the window a reader is taken to be at, away from both ends of the chat. */
const READING_SHARE = 0.4;
/** Two threads at about the same distance do not take turns. Less than the height of a line. */
const SWITCH_MARGIN = 8;

/**
 * The height in the content the reader is at. It runs from the first line at the top of the chat
 * to the last one at its end, so that scrolling passes every text.
 */
export function readingLine(input: {
  scrollTop: number;
  viewHeight: number;
  contentHeight: number;
}): number {
  const { contentHeight, scrollTop, viewHeight } = input;
  const usual = viewHeight * READING_SHARE;
  const left = Math.max(0, contentHeight - viewHeight - scrollTop);
  const rest = viewHeight - usual;
  if (left < rest) return scrollTop + usual + (rest - left);
  return scrollTop + Math.min(usual, scrollTop);
}

/** The box whose text is closest to the line, keeping the current one when it is about as close. */
export function closestBox(
  boxes: readonly MarginBox[],
  line: number,
  current: string | null,
): string | null {
  let best: { key: string; distance: number } | null = null;
  for (const { anchor, key } of boxes) {
    if (!anchor) continue;
    const distance = Math.abs(anchor.top - line) - (key === current ? SWITCH_MARGIN : 0);
    if (!best || distance < best.distance) best = { key, distance };
  }
  return best?.key ?? null;
}

/**
 * How far the active box stands above its text, so that all of it, the field included, is in the
 * window while its text is. Past the chat's end nobody could scroll to the rest of it.
 */
export function liftOf(
  box: MarginBox,
  view: { scrollTop: number; viewHeight: number; contentHeight: number },
): number {
  if (!box.anchor) return 0;
  const { top } = box.anchor;
  const { contentHeight, scrollTop, viewHeight } = view;
  const viewBottom = scrollTop + viewHeight;
  const overContent = top + box.height + MARGIN_GAP - contentHeight;
  const isInView = top >= scrollTop && top < viewBottom;
  const overView = isInView
    ? Math.min(top + box.height + MARGIN_GAP - viewBottom, top - scrollTop - MARGIN_GAP)
    : 0;
  return Math.max(0, overContent, overView);
}

/** Whether a box that gave way to the active one starts above the window. */
export function hidesPushedBox(
  boxes: readonly MarginBox[],
  active: { key: string | null; lift: number },
  windowTop: number,
): boolean {
  const tops = stackBoxes(boxes, active);
  return boxes.some(({ anchor, key }) => {
    const top = tops.get(key);
    if (key === active.key || !anchor || top === undefined) return false;
    return top < anchor.top && top < windowTop;
  });
}

/**
 * How far the boxes can be moved along the chat when it does not scroll any further: down to the
 * end of the last one, and up to the start of the first one. The chat may be shorter than they are.
 */
export function reachOf(
  boxes: readonly MarginBox[],
  tops: ReadonlyMap<string, number>,
  contentHeight: number,
): { up: number; down: number } {
  let up = 0;
  let down = 0;
  for (const { height, key } of boxes) {
    const top = tops.get(key);
    if (top === undefined) continue;
    up = Math.min(up, top - MARGIN_GAP);
    down = Math.max(down, top + height + MARGIN_GAP - contentHeight);
  }
  return { up, down };
}

/** How far a box that goes on below the window fades out there, up to `most`. */
export function fadeBelow(
  boxes: readonly MarginBox[],
  tops: ReadonlyMap<string, number>,
  windowEnd: number,
  most: number,
): number {
  let fade = 0;
  for (const { height, key } of boxes) {
    const top = tops.get(key);
    if (top === undefined || top >= windowEnd) continue;
    fade = Math.max(fade, Math.min(most, top + height - windowEnd));
  }
  return fade;
}

/** `pan`, brought closer to nothing by `distance`. */
export function easePan(pan: number, distance: number): number {
  return Math.sign(pan) * Math.max(0, Math.abs(pan) - Math.abs(distance));
}

/** The nearest pan to `pan` that shows all of a box, and its top if it does not fit. */
export function panToShow(
  box: { top: number; height: number },
  pan: number,
  view: { scrollTop: number; viewHeight: number },
): number {
  const mostForTop = box.top - view.scrollTop - MARGIN_GAP;
  const leastForEnd = box.top + box.height + MARGIN_GAP - view.scrollTop - view.viewHeight;
  return Math.min(mostForTop, Math.max(leastForEnd, pan));
}

/**
 * Where each box stands: the active one beside its text, the others beside theirs unless that
 * takes room from their neighbour towards the active one, which then pushes them away from it.
 */
export function stackBoxes(
  boxes: readonly MarginBox[],
  active: { key: string | null; lift: number },
): ReadonlyMap<string, number> {
  const placed = boxes
    .flatMap(({ anchor, height, key }) => (anchor ? [{ key, height, ...anchor }] : []))
    .toSorted((one, other) => one.top - other.top || one.left - other.left);
  const at = Math.max(
    0,
    placed.findIndex(({ key }) => key === active.key),
  );
  const tops = new Map<string, number>();
  const start = placed[at];
  if (!start) return tops;
  const top = start.top - (start.key === active.key ? active.lift : 0);
  tops.set(start.key, top);
  let limit = top;
  for (const box of placed.slice(0, at).toReversed()) {
    limit = Math.min(box.top, limit - MARGIN_GAP - box.height);
    tops.set(box.key, limit);
  }
  limit = top + start.height;
  for (const box of placed.slice(at + 1)) {
    const next = Math.max(box.top, limit + MARGIN_GAP);
    tops.set(box.key, next);
    limit = next + box.height;
  }
  return tops;
}
