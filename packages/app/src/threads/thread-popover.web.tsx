import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { CHAT_ROWS_ATTRIBUTE, createChatRailShift } from "@/chat-rail/shift.web";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OVERLAY_Z, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { ChatThreadBox } from "./chat-thread-box";
import { chatEdges, columnEdges } from "./chat-edges.web";
import { usePagePlaces, type ChatThreads } from "./context";
import {
  chooseTextSide,
  marginBoxTop,
  MARGIN_BOX_WIDTH,
  resolveBoxPlacement,
  textBoxPosition,
  type Box,
} from "./placement";
import { THREAD_SURFACE_WIDTH, ThreadSurface } from "./thread-surface";

const GAP = 8;
const MAX_HEIGHT = 480;

/** Where a thread's selection is. Not exact when only its message was found. */
export interface ThreadPlace {
  rect: Box;
  isExact: boolean;
}

/**
 * The thread box beside its selection, or under it where there is no room beside the text. It
 * follows the selection while the chat scrolls, and waits at the edge when the selection leaves.
 */
export function ThreadPopover({
  chat,
  getRoot,
  findPlace,
  closesOutside,
  onClose,
}: {
  chat: ChatThreads;
  getRoot(): HTMLElement | null;
  /** Null when the selection is not mounted, or is not in this chat. */
  findPlace(): ThreadPlace | null;
  /** Whether a press outside closes the box, which may stand beside the text or over it. */
  closesOutside(isOverText: boolean): boolean;
  onClose(): void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const isOverTextRef = useRef(false);
  const pages = usePagePlaces();
  const layer = useGlobalOverlayLayer("floating", true);
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    },
    [onClose],
  );
  // The chat stays usable beside the box, so the box claims Escape and nothing else.
  const overlay = useOverlayRegistration({
    keys: ["Escape"],
    active: true,
    layer,
    manageFocus: false,
    name: "paseo/thread",
    onKeyDown: handleKeyDown,
  });
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const before = document.activeElement;
    return () => {
      if (!frame?.contains(document.activeElement)) return;
      if (before instanceof HTMLElement) before.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const rows = getRoot()?.querySelector<HTMLElement>(`[${CHAT_ROWS_ATTRIBUTE}]`);
    const scroller = rows?.parentElement;
    if (!frame || !rows || !scroller) return;
    const rail = createChatRailShift(rows);
    let side: "below" | "above" | null = null;
    let last: ThreadPlace | null = null;
    const place = () => {
      const edges = chatEdges(scroller);
      // Hidden with its tab.
      if (edges.right <= edges.left) return;
      const found = findPlace();
      // A message that is partly unmounted must not pull the box to another of its rows.
      if (found && (found.isExact || !last?.isExact)) last = found;
      const at = last?.rect;
      const placement = resolveBoxPlacement({
        chat: edges,
        column: columnEdges(rows, edges.left),
        gutter: Number.parseFloat(getComputedStyle(rows).paddingLeft),
      });
      const isBeside = placement.kind === "margin";
      const width = isBeside
        ? MARGIN_BOX_WIDTH
        : Math.min(THREAD_SURFACE_WIDTH, edges.right - edges.left - GAP * 2);
      isOverTextRef.current = !isBeside;
      frame.style.width = `${width}px`;
      frame.style.maxHeight = `${Math.min(MAX_HEIGHT, edges.bottom - edges.top - GAP * 2)}px`;
      const height = frame.offsetHeight;
      if (placement.kind === "margin") {
        side = null;
        rail.set(placement.shift);
        frame.style.left = `${placement.left}px`;
        const selectionTop = at?.top ?? Number.POSITIVE_INFINITY;
        frame.style.top = `${marginBoxTop({ selectionTop, height, chat: edges })}px`;
        return;
      }
      rail.set(0);
      const selection = at ?? new DOMRect(edges.right, edges.bottom, 0, 0);
      // Chosen once: an answer that grows the box must not flip it.
      side ??= chooseTextSide(selection, edges);
      const position = textBoxPosition({ side, selection, size: { width, height }, chat: edges });
      frame.style.left = `${position.left}px`;
      frame.style.top = `${position.top}px`;
    };
    place();
    let request = 0;
    const schedule = () => {
      request ||= requestAnimationFrame(() => {
        request = 0;
        place();
      });
    };
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    // A page tells where its passages are a moment after it was asked.
    const unsubscribe = pages?.subscribe(schedule);
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    observer.observe(frame);
    return () => {
      cancelAnimationFrame(request);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      unsubscribe?.();
      observer.disconnect();
      rail.release();
    };
  }, [findPlace, getRoot, pages]);

  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (frameRef.current?.contains(event.target)) return;
      // A menu or tooltip of the box is in the overlay root, and handles its own presses.
      if (getOverlayRoot().contains(event.target)) return;
      if (closesOutside(isOverTextRef.current)) onClose();
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [closesOutside, onClose]);

  const style = useMemo(
    () =>
      ({
        position: "fixed",
        zIndex: Math.max(layer, OVERLAY_Z.floating),
        pointerEvents: "auto",
        display: "flex",
        flexDirection: "column",
      }) as const,
    [layer],
  );
  return createPortal(
    <div ref={frameRef} style={style} data-testid="thread-popover">
      <ThreadSurface ref={overlay.ref}>
        <ChatThreadBox chat={chat} />
      </ThreadSurface>
    </div>,
    getOverlayRoot(),
  );
}
