import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useOverlayLayer } from "@/lib/overlay-root";
import { usePaneFocus } from "@/panels/pane-context";
import { ChatThreadBox } from "./chat-thread-box";
import { isWritten, usePagePlaces, type ChatThreads } from "./context";
import { closestBox, liftOf, MARGIN_GAP, readingLine, stackBoxes, type MarginBox } from "./margin";
import type { PagePlaces } from "./page-places";
import { MARGIN_BOX_WIDTH } from "./placement";
import { ThreadPlaces } from "./thread-places.web";
import { ThreadSurface } from "./thread-surface";

const MAX_HEIGHT = 480;
/** Puts the quote in the box's first line on a level with the text it is from. */
const HEADER_INSET = 12;
const SLIDE_MS = 200;
/** A box the user chose stays the active one until the reader has moved on by this much. */
const HOLD_PIXELS = 80;
/** A wheel or a key scrolls the chat for about this long. */
const INPUT_MS = 400;
const SETTLE_MS = 150;

const SLIDING = "data-sliding";
const STYLE = `
[data-thread-margin] > [data-thread-frame] { translate: 0 var(--offset, 0px); }
[data-thread-margin][${SLIDING}] > [data-thread-frame] { transition: translate ${SLIDE_MS}ms ease; }
@media (prefers-reduced-motion: reduce) {
  [data-thread-margin][${SLIDING}] > [data-thread-frame] { transition: none; }
}`;

/**
 * The open threads in the margin, each beside its text. They are part of the chat's scrolling
 * content, so the browser moves them with the text; only their distance from it is set here, when
 * a box opens, goes, grows or becomes the active one.
 */
export function ThreadMargin({
  chat,
  host,
  left,
  getRoot,
  isRevealing,
}: {
  chat: ChatThreads;
  host: HTMLElement;
  /** Of the boxes, in the chat's content. */
  left: number;
  getRoot(): HTMLElement | null;
  /** The chat is still on its way to the text of the box that was opened last. */
  isRevealing: boolean;
}) {
  const { isInteractive } = usePaneFocus();
  const { activate, activeKey, boxes, focus, minimise } = chat;
  const pages = usePagePlaces();
  const model = useMarginModel(chat, host, getRoot, pages);
  const layer = useOverlayLayer("floating");
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape" || !activeKey || !model.takesEscape(activeKey)) return false;
      event.preventDefault();
      event.stopPropagation();
      minimise(activeKey);
      return true;
    },
    [activeKey, minimise, model],
  );
  // The chat stays usable beside the boxes, so they claim Escape and nothing else.
  const overlay = useOverlayRegistration({
    keys: ["Escape"],
    active: isInteractive && activeKey !== null,
    layer,
    manageFocus: false,
    name: "paseo/thread",
    onKeyDown: handleKeyDown,
  });
  useEffect(
    () =>
      pages?.onEscape(() => {
        if (activeKey && model.takesEscape(activeKey)) minimise(activeKey);
      }),
    [activeKey, minimise, model, pages],
  );
  useEffect(() => {
    if (focus?.isTakeover) model.takeCursor(focus.key);
    else if (focus) model.focus(focus.key, focus.leavesCursor);
  }, [focus, model]);
  const focusKey = focus?.key;
  useLayoutEffect(() => {
    if (focusKey && !isRevealing) model.arrive(focusKey);
  }, [focusKey, isRevealing, model]);
  const choose = useCallback(
    (key: string) => {
      model.hold(key);
      activate(key);
    },
    [activate, model],
  );
  return createPortal(
    <>
      <style>{STYLE}</style>
      {boxes.map((box) => (
        <Frame
          key={box.key}
          boxKey={box.key}
          left={left}
          isActive={box.key === activeKey}
          model={model}
          onChoose={choose}
        >
          <ThreadSurface ref={box.key === activeKey ? overlay.ref : undefined}>
            <ChatThreadBox chat={chat} box={box} autoFocus={false} />
          </ThreadSurface>
        </Frame>
      ))}
    </>,
    host,
  );
}

function Frame({
  boxKey,
  left,
  isActive,
  model,
  onChoose,
  children,
}: {
  boxKey: string;
  left: number;
  isActive: boolean;
  model: MarginModel;
  onChoose(key: string): void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = ref.current;
    return frame ? model.add(boxKey, frame) : undefined;
  }, [boxKey, model]);
  // On click, not on press: the box slides to its text, away from under a pressed button.
  const choose = useCallback(() => {
    if (!isActive) onChoose(boxKey);
  }, [boxKey, isActive, onChoose]);
  const hold = useCallback(() => model.hold(boxKey), [boxKey, model]);
  const style = useMemo(() => ({ ...FRAME, left, zIndex: isActive ? 2 : 1 }), [isActive, left]);
  return (
    // The box's own buttons are the ways in for a keyboard; this only follows where the user is.
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      ref={ref}
      style={style}
      data-thread-frame={isActive ? "active" : ""}
      data-testid="thread-margin-box"
      onClick={isActive ? hold : choose}
      onInput={isActive ? hold : choose}
    >
      {children}
    </div>
  );
}

const FRAME = {
  position: "absolute",
  top: 0,
  width: MARGIN_BOX_WIDTH,
  maxHeight: `var(--thread-max-height, ${MAX_HEIGHT}px)`,
  display: "flex",
  flexDirection: "column",
  pointerEvents: "auto",
} as const satisfies CSSProperties;

/** Places the boxes, and finds the one the reader is at. One per chat, for as long as it shows. */
class MarginModel {
  private readonly frames = new Map<string, HTMLElement>();
  private anchors = new Map<string, { top: number; left: number }>();
  private readonly heights = new Map<string, number>();
  /** For threads whose text the chat does not have: the row the reader was at when they opened. */
  private readonly fallbacks = new Map<string, { messageId: string; offset: number }>();
  private readonly places: ThreadPlaces;
  private lift = 0;
  /** The box that has the cursor, or had it when its field left the document. */
  private cursorKey: string | null = null;
  private held: { key: string; moved: number } | null = null;
  /** Where the active box was that has just been put away. */
  private leftAt: number | null = null;
  private placedKey: string | null = null;
  private placedKeys = "";
  private view = { scrollTop: 0, viewHeight: 0, contentHeight: 0 };
  private lastInput = Number.NEGATIVE_INFINITY;
  private isPressed = false;
  private measureRequest = 0;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private slideTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly observer: ResizeObserver;
  private readonly rows: HTMLElement;
  private readonly scroller: HTMLElement;
  private stop: () => void = () => {};

  constructor(
    private readonly host: HTMLElement,
    getRoot: () => HTMLElement | null,
    private readonly pages: PagePlaces | null,
    private readonly getChat: () => ChatThreads,
  ) {
    this.rows = host.parentElement!;
    this.scroller = this.rows.parentElement!;
    this.places = new ThreadPlaces(getRoot, pages);
    this.observer = new ResizeObserver((entries) => this.handleResize(entries));
  }

  connect(): () => void {
    const { observer, rows, scroller } = this;
    const input = () => {
      this.lastInput = performance.now();
    };
    const press = (event: PointerEvent) => {
      this.isPressed = !(event.target instanceof Node && this.host.contains(event.target));
      this.closeEmptyOutside(event.target);
      this.cursorKey = this.keyAt(event.target);
    };
    const focusIn = (event: FocusEvent) => {
      this.cursorKey = this.keyAt(event.target);
    };
    const release = () => {
      this.isPressed = false;
    };
    const scroll = () => this.handleScroll();
    scroller.addEventListener("scroll", scroll, { passive: true });
    scroller.addEventListener("wheel", input, { passive: true });
    scroller.addEventListener("touchmove", input, { passive: true });
    scroller.addEventListener("keydown", input);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("focusin", focusIn, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    const unsubscribe = this.pages?.subscribe(() => this.requestMeasure());
    observer.observe(scroller);
    observer.observe(rows);
    this.stop = () => {
      scroller.removeEventListener("scroll", scroll);
      scroller.removeEventListener("wheel", input);
      scroller.removeEventListener("touchmove", input);
      scroller.removeEventListener("keydown", input);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("focusin", focusIn, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      unsubscribe?.();
      observer.disconnect();
      cancelAnimationFrame(this.measureRequest);
      clearTimeout(this.settleTimer);
      clearTimeout(this.slideTimer);
      this.host.removeAttribute(SLIDING);
    };
    return () => this.stop();
  }

  add(key: string, frame: HTMLElement): () => void {
    const before = document.activeElement;
    this.frames.set(key, frame);
    this.observer.observe(frame);
    return () => {
      if (key === this.placedKey) this.leftAt = this.anchors.get(key)?.top ?? null;
      this.frames.delete(key);
      this.heights.delete(key);
      this.anchors.delete(key);
      this.observer.unobserve(frame);
      if (this.held?.key === key) this.held = null;
      // The cursor goes back to where it was before the box opened.
      if (!frame.contains(document.activeElement)) return;
      if (before instanceof HTMLElement && before.isConnected)
        before.focus({ preventScroll: true });
    };
  }

  private keyAt(target: EventTarget | null): string | null {
    if (!(target instanceof Node)) return null;
    return [...this.frames].find(([, frame]) => frame.contains(target))?.[0] ?? null;
  }

  /** The user's own choice: scrolling takes the active place from it only after a while. */
  hold(key: string): void {
    this.held = { key, moved: 0 };
  }

  /** The field of a new thread made way for that of the started one. */
  takeCursor(key: string): void {
    if (this.cursorKey === key) this.focus(key);
  }

  focus(key: string, leavesCursor = false): void {
    this.hold(key);
    this.place();
    if (leavesCursor) return;
    const field = this.frames.get(key)?.querySelector("textarea");
    if (!field) return;
    // The chat must not scroll: the box comes to the reader.
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }

  /** The chat is at the box's text, or does not have it. The box then stands where the reader is. */
  arrive(key: string): void {
    this.readView();
    if (this.view.viewHeight === 0) return;
    this.measure();
    if (this.frames.has(key) && !this.isAnchorInView(key)) this.standAtReader(key);
    this.update();
  }

  private isAnchorInView(key: string): boolean {
    const { scrollTop, viewHeight } = this.view;
    const top = this.anchors.get(key)?.top;
    return top !== undefined && top >= scrollTop && top < scrollTop + viewHeight;
  }

  private standAtReader(key: string): void {
    const at = this.scroller.getBoundingClientRect().top + this.view.viewHeight / 3;
    const row = [...this.rows.querySelectorAll<HTMLElement>("[data-message-id]")].findLast(
      (candidate) => candidate.getBoundingClientRect().top <= at,
    );
    if (!row) return;
    const { messageId = "" } = row.dataset;
    this.fallbacks.set(key, { messageId, offset: at - row.getBoundingClientRect().top });
  }

  private fallbackTop(key: string): number | null {
    const fallback = this.fallbacks.get(key);
    const row = fallback && findMessageRows(this.rows, fallback.messageId)[0];
    return row ? row.getBoundingClientRect().top + fallback.offset : null;
  }

  /** Whether Escape means this box: the reader sees it, or has just opened it. */
  takesEscape(key: string): boolean {
    return this.held?.key === key || this.isInView(key);
  }

  private isInView(key: string): boolean {
    const frame = this.frames.get(key)?.getBoundingClientRect();
    const view = this.scroller.getBoundingClientRect();
    return (
      frame !== undefined &&
      this.anchors.has(key) &&
      frame.height > 0 &&
      frame.bottom > view.top &&
      frame.top < view.bottom
    );
  }

  /** After the boxes or the active one changed, or the text moved. */
  update(): void {
    this.readView();
    if (this.view.viewHeight === 0) return;
    this.measure();
    this.place();
  }

  private readView(): void {
    const { rows, scroller } = this;
    this.view = {
      scrollTop: scroller.scrollTop,
      viewHeight: scroller.clientHeight,
      contentHeight: rows.offsetHeight,
    };
    const most = Math.min(MAX_HEIGHT, this.view.viewHeight - 2 * MARGIN_GAP);
    this.host.style.setProperty("--thread-max-height", `${Math.max(120, most)}px`);
  }

  private measure(): void {
    const { boxes, threads } = this.getChat();
    const origin = this.rows.getBoundingClientRect();
    this.anchors = new Map();
    for (const box of boxes) {
      const place = this.places.find(box, threads);
      const fallback = place ? null : this.fallbackTop(box.key);
      if (place) {
        const { left, top } = place.rect;
        this.anchors.set(box.key, {
          top: top - origin.top - HEADER_INSET,
          left: left - origin.left,
        });
      } else if (fallback !== null) {
        this.anchors.set(box.key, { top: fallback - origin.top, left: 0 });
      }
      const frame = this.frames.get(box.key);
      if (frame) this.heights.set(box.key, frame.offsetHeight);
    }
  }

  private boxes(): MarginBox[] {
    return this.getChat().boxes.map(({ key }) => ({
      key,
      anchor: this.anchors.get(key) ?? null,
      height: this.heights.get(key) ?? 0,
    }));
  }

  private place(): void {
    const boxes = this.boxes();
    const { activeKey } = this.getChat();
    const active = boxes.find(({ key }) => key === activeKey);
    if (active && !active.anchor && activeKey !== this.placedKey) {
      // Just opened: `arrive` gives it its place in a moment, and until then nobody takes over.
      this.write(boxes, this.placedKey, false);
      return;
    }
    // The one before was put away, or its text left the document.
    if (!active?.anchor && this.follow(boxes)) return;
    this.leftAt = null;
    const keys = boxes.flatMap(({ anchor, key }) => (anchor ? [key] : [])).join("\n");
    const isRearranged = activeKey !== this.placedKey || keys !== this.placedKeys;
    this.placedKey = activeKey;
    this.placedKeys = keys;
    this.lift = active ? liftOf(active, this.view) : 0;
    this.write(boxes, activeKey, isRearranged);
  }

  private write(boxes: readonly MarginBox[], activeKey: string | null, slides: boolean): void {
    if (slides) this.slide();
    const tops = stackBoxes(boxes, { key: activeKey, lift: this.lift });
    for (const { anchor, key } of boxes) {
      const frame = this.frames.get(key);
      if (!frame) continue;
      const top = tops.get(key);
      // Not `visibility`: a box the user types in keeps the cursor while its text is away.
      frame.style.opacity = top === undefined ? "0" : "1";
      frame.style.pointerEvents = top === undefined ? "none" : "auto";
      if (top === undefined || !anchor) continue;
      frame.style.top = `${anchor.top}px`;
      frame.style.setProperty("--offset", `${top - anchor.top}px`);
    }
  }

  /** The boxes glide to their new places; at any other time they go with their text at once. */
  private slide(): void {
    this.host.setAttribute(SLIDING, "");
    clearTimeout(this.slideTimer);
    this.slideTimer = setTimeout(() => this.host.removeAttribute(SLIDING), SLIDE_MS + 50);
  }

  /** Makes the box the reader is at the active one. True when that is another one. */
  private follow(boxes: readonly MarginBox[]): boolean {
    const { activate, activeKey } = this.getChat();
    const next = closestBox(boxes, this.leftAt ?? readingLine(this.view), activeKey);
    if (!next || next === activeKey) return false;
    // It takes over the place of the one that was put away, also while the reader scrolls a little.
    if (this.leftAt !== null) this.hold(next);
    activate(next);
    return true;
  }

  private handleScroll(): void {
    const { scrollTop } = this.scroller;
    const moved = Math.abs(scrollTop - this.view.scrollTop);
    this.view.scrollTop = scrollTop;
    const byUser = this.isPressed || performance.now() - this.lastInput < INPUT_MS;
    if (this.held && byUser) this.held.moved += moved;
    // A message far away comes into the document while the chat scrolls, and leaves it.
    if (this.getChat().boxes.some(({ key }) => !this.places.isHeld(key))) this.requestMeasure();
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.settle(), SETTLE_MS);
    if (this.held && (this.held.moved < HOLD_PIXELS || this.isTyping(this.held.key))) return;
    this.held = null;
    this.follow(this.boxes());
  }

  /** Scrolling left more or less room under the active box: it stands as close to its text as fits. */
  private settle(): void {
    this.readView();
    const boxes = this.boxes();
    const { activeKey } = this.getChat();
    const active = boxes.find(({ key }) => key === activeKey);
    const lift = active ? liftOf(active, this.view) : 0;
    if (lift === this.lift) return;
    this.lift = lift;
    this.write(boxes, activeKey, true);
  }

  private isTyping(key: string): boolean {
    const field = document.activeElement;
    return (
      field instanceof HTMLTextAreaElement &&
      field.value.trim().length > 0 &&
      this.frames.get(key)?.contains(field) === true
    );
  }

  private requestMeasure(): void {
    this.measureRequest ||= requestAnimationFrame(() => {
      this.measureRequest = 0;
      this.update();
    });
  }

  private handleResize(entries: readonly ResizeObserverEntry[]): void {
    const previous = this.view;
    this.readView();
    const { contentHeight, viewHeight } = this.view;
    if (viewHeight === 0) return;
    const isWindow = previous.viewHeight !== viewHeight;
    const isBox = entries.some(({ target }) => target !== this.rows && target !== this.scroller);
    if (!isWindow && !isBox && previous.contentHeight === contentHeight) return;
    this.measure();
    if (isWindow || isBox || contentHeight < previous.contentHeight) this.place();
    // The chat grew or shrank around the boxes: each stays where it is beside its text.
    else this.write(this.boxes(), this.getChat().activeKey, false);
  }

  /** A new thread with nothing written in it goes when the user turns to something else. */
  private closeEmptyOutside(target: EventTarget | null): void {
    const chat = this.getChat();
    if (!(target instanceof Element) || target.closest("#overlay-root")) return;
    for (const box of chat.boxes) {
      if (box.kind !== "new" || this.frames.get(box.key)?.contains(target)) continue;
      if (!isWritten(box, `${chat.serverId}:${chat.agentId}`)) chat.minimise(box.key);
    }
  }
}

function useMarginModel(
  chat: ChatThreads,
  host: HTMLElement,
  getRoot: () => HTMLElement | null,
  pages: PagePlaces | null,
): MarginModel {
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const model = useMemo(
    () => new MarginModel(host, getRoot, pages, () => chatRef.current),
    [getRoot, host, pages],
  );
  useLayoutEffect(() => model.connect(), [model]);
  const { activeKey, boxes } = chat;
  // The places follow the boxes and the active one; `update` reads both itself.
  useLayoutEffect(() => model.update(), [activeKey, boxes, model]);
  return model;
}
