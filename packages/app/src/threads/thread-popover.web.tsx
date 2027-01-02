import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type RefObject,
} from "react";
import { ChatFindState } from "@/agent-stream/chat-find/context";
import { createPortal } from "react-dom";
import { CHAT_ROWS_ATTRIBUTE } from "@/chat-rail/shift.web";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OVERLAY_Z, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { usePaneFocus } from "@/panels/pane-context";
import { ChatThreadBox } from "./chat-thread-box";
import { chatEdges } from "./chat-edges.web";
import { takesCursor, usePagePlaces, type ChatThreads } from "./context";
import type { OpenBox } from "./open-threads";
import { chooseTextSide, textBoxPosition, type Box } from "./placement";
import { THREAD_SURFACE_WIDTH, ThreadSurface } from "./thread-surface";

const GAP = 8;
const MAX_HEIGHT = 480;

/** Where a thread's selection is. Not exact when only its message was found. */
export interface ThreadPlace {
  rect: Box;
  isExact: boolean;
}

/**
 * The active thread under its text, in a window with no room beside the chat. It follows the text
 * while the chat scrolls, and waits at the edge when the text leaves.
 */
export function ThreadPopover({
  chat,
  box,
  frameRef,
  getRoot,
  findPlace,
  closesOutside,
  onClose,
}: {
  chat: ChatThreads;
  box: OpenBox;
  frameRef: RefObject<HTMLDivElement | null>;
  getRoot(): HTMLElement | null;
  /** Null when the selection is not mounted, or is not in this chat. */
  findPlace(): ThreadPlace | null;
  /** Whether a press outside puts the box away. */
  closesOutside(press: PointerEvent): boolean;
  onClose(): void;
}) {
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
  useEffect(() => pages?.onEscape(onClose), [onClose, pages]);
  // The box is over the whole window, so it has to leave with a chat that is hidden with its tab.
  const [isInLayout, setIsInLayout] = useState(true);
  // Another screen can also cover this one, which keeps its layout.
  const find = useContext(ChatFindState);
  const isShown = usePaneFocus().isWorkspaceFocused && isInLayout && find !== "thread";
  // The chat stays usable beside the box, so the box claims Escape and nothing else.
  const overlay = useOverlayRegistration({
    keys: ["Escape"],
    active: isShown && find === "closed",
    layer,
    manageFocus: false,
    name: "paseo/thread",
    onKeyDown: handleKeyDown,
  });
  // Read while rendering: the field takes the cursor before an effect of this component runs.
  const [before] = useState(() => document.activeElement);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    return () => {
      if (!frame?.contains(document.activeElement)) return;
      if (before instanceof HTMLElement) before.focus({ preventScroll: true });
    };
  }, [before, frameRef]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const rows = getRoot()?.querySelector<HTMLElement>(`[${CHAT_ROWS_ATTRIBUTE}]`);
    const scroller = rows?.parentElement;
    if (!frame || !rows || !scroller) return;
    let side: "below" | "above" | null = null;
    let last: ThreadPlace | null = null;
    const place = () => {
      const edges = chatEdges(scroller);
      const hasLayout = edges.right > edges.left;
      setIsInLayout(hasLayout);
      if (!hasLayout) return;
      const found = findPlace();
      // A message that is partly unmounted must not pull the box to another of its rows.
      if (found && (found.isExact || !last?.isExact)) last = found;
      const at = last?.rect;
      const width = Math.min(THREAD_SURFACE_WIDTH, edges.right - edges.left - GAP * 2);
      frame.style.width = `${width}px`;
      frame.style.maxHeight = `${Math.min(MAX_HEIGHT, edges.bottom - edges.top - GAP * 2)}px`;
      const height = frame.offsetHeight;
      const selection = at ?? new DOMRect(edges.right, edges.bottom, 0, 0);
      // Chosen once the text is known: an answer that grows the box must not flip it.
      const chosen = side ?? chooseTextSide(selection, edges);
      if (last?.isExact) side = chosen;
      const size = { width, height };
      const position = textBoxPosition({ side: chosen, selection, size, chat: edges });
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
    };
  }, [findPlace, frameRef, getRoot, pages]);

  useEffect(() => {
    if (!isShown) return;
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (frameRef.current?.contains(event.target)) return;
      if (event.target.closest("[data-chat-find-widget]")) return;
      // A menu or tooltip of the box is in the overlay root, and handles its own presses.
      if (getOverlayRoot().contains(event.target)) return;
      if (closesOutside(event)) onClose();
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [closesOutside, frameRef, isShown, onClose]);

  const style = useMemo(
    () =>
      ({
        position: "fixed",
        zIndex: Math.max(layer, OVERLAY_Z.floating),
        pointerEvents: "auto",
        visibility: isShown ? "visible" : "hidden",
        display: "flex",
        flexDirection: "column",
      }) as const,
    [isShown, layer],
  );
  return createPortal(
    <div ref={frameRef} style={style} data-testid="thread-popover">
      <ThreadSurface ref={overlay.ref}>
        <ChatThreadBox chat={chat} box={box} autoFocus={takesCursor(chat, box)} />
      </ThreadSurface>
    </div>,
    getOverlayRoot(),
  );
}
