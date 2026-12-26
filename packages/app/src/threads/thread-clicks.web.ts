/** What a click inside lit text is for already. */
const CONTROL =
  'a, button, input, select, textarea, summary, label, [role="button"], [role="link"], [role="checkbox"], [role="tab"]';
/** A second click selects a word. Opening a thread can move the text away from under it. */
const DOUBLE_CLICK_MS = 250;
const LIT_ATTRIBUTE = "data-thread-text";
/** A painted highlight takes no cursor of its own. */
export const LIT_TEXT_STYLE = `[${LIT_ATTRIBUTE}] { cursor: pointer !important; }`;

/** Whether the point is on the text of a range, not in the space around its lines. */
export function createPointTest(x: number, y: number): (range: Range) => boolean {
  const caret = caretAt(x, y);
  if (!(caret?.node instanceof Text)) return () => false;
  const { node, offset } = caret;
  return (range) => {
    if (!range.isPointInRange(node, offset)) return false;
    const part = document.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    return [...part.getClientRects()].some(
      (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
    );
  };
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  if ("caretPositionFromPoint" in document) {
    const position = document.caretPositionFromPoint(x, y);
    return position && { node: position.offsetNode, offset: position.offset };
  }
  // Safari before 18.4.
  const range = (document as Document).caretRangeFromPoint(x, y);
  return range && { node: range.startContainer, offset: range.startOffset };
}

/**
 * Clicks on the lit text of threads, which is only painted and gets no events. Dragging and
 * double clicks still select, and links still open.
 */
export function observeThreadClicks({
  element,
  findThreads,
  isOpen,
  onClick,
}: {
  element: HTMLElement;
  findThreads(x: number, y: number): readonly string[];
  /** Whether the thread shows already, so that nothing moves when it becomes the active one. */
  isOpen(threadId: string): boolean;
  onClick(threadIds: readonly string[], options: { byTouch: boolean }): void;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  let hovered: Element | null = null;
  let byTouch = false;
  const hover = (target: Element | null) => {
    if (target === hovered) return;
    hovered?.removeAttribute(LIT_ATTRIBUTE);
    target?.setAttribute(LIT_ATTRIBUTE, "");
    hovered = target;
  };
  const press = (event: PointerEvent) => {
    clearTimeout(timer);
    byTouch = event.pointerType === "touch";
  };
  const move = ({ buttons, clientX, clientY, pointerType, target }: PointerEvent) => {
    if (pointerType !== "mouse" || buttons !== 0) return;
    cancelAnimationFrame(request);
    request = requestAnimationFrame(() => {
      const isLit = target instanceof Element && findThreads(clientX, clientY).length > 0;
      hover(isLit ? target : null);
    });
  };
  const click = (event: MouseEvent) => {
    const { altKey, clientX, clientY, ctrlKey, detail, metaKey, shiftKey, target } = event;
    if (event.defaultPrevented || detail !== 1 || altKey || ctrlKey || metaKey || shiftKey) return;
    if (!(target instanceof Element) || target.closest(CONTROL)) return;
    const threadIds = findThreads(clientX, clientY);
    if (threadIds.length === 0) return;
    const isAtOnce = byTouch || threadIds.every(isOpen);
    timer = setTimeout(
      () => {
        // A click into a selection clears it right after this event; a drag leaves one.
        if (window.getSelection()?.isCollapsed !== false) onClick(threadIds, { byTouch });
      },
      isAtOnce ? 0 : DOUBLE_CLICK_MS,
    );
  };
  document.addEventListener("pointerdown", press, true);
  element.addEventListener("pointermove", move);
  element.addEventListener("click", click);
  return () => {
    clearTimeout(timer);
    cancelAnimationFrame(request);
    hover(null);
    document.removeEventListener("pointerdown", press, true);
    element.removeEventListener("pointermove", move);
    element.removeEventListener("click", click);
  };
}
