import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChatFindState } from "@/agent-stream/chat-find/context";
import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useOverlayLayer } from "@/lib/overlay-root";
import { usePaneFocus } from "@/panels/pane-context";
import { ChatThreadBox } from "./chat-thread-box";
import { setLaneFade } from "./composer-lane.web";
import { isWritten, usePagePlaces, type ChatThreads } from "./context";
import {
  closestBox,
  easePan,
  fadeBelow,
  hidesPushedBox,
  liftOf,
  MARGIN_GAP,
  panToShow,
  reachOf,
  readingLine,
  stackBoxes,
  type MarginBox,
} from "./margin";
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
/** Wheel events closer together than this are one movement of the fingers. */
const GESTURE_MS = 150;
const WHEEL_LINE = 16;
/** At the window's lower edge, over a box that goes on below it. */
const FADE_HEIGHT = 40;

const SLIDING = "data-sliding";
const STYLE = `
[data-thread-margin] > [data-thread-frame] { translate: 0 var(--offset, 0px); }
[data-thread-margin][${SLIDING}] > [data-thread-frame] { transition: translate ${SLIDE_MS}ms ease; }
[data-thread-margin] [data-testid="thread-messages"] { overscroll-behavior: auto !important; }
@media (prefers-reduced-motion: reduce) {
  [data-thread-margin][${SLIDING}] > [data-thread-frame] { transition: none; }
}`;

/**
 * The open threads in the margin, each beside its text. They are part of the chat's scrolling
 * content, so the browser moves them with the text; only their distance from it is set here, when
 * a box opens, goes, grows or becomes the active one, and when the wheel turns on at an end of the
 * chat that the boxes go past.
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
  const find = useContext(ChatFindState);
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
    active: isInteractive && activeKey !== null && find === "closed",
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
  const isRevealingRef = useRef(isRevealing);
  isRevealingRef.current = isRevealing;
  useEffect(() => {
    if (focus?.isTakeover) model.takeCursor(focus.key);
    // While the chat is on its way to the text, the box waits for it there.
    else if (focus) model.focus(focus.key, focus.leavesCursor, !isRevealingRef.current);
  }, [focus, model]);
  const focusKey = focus?.key;
  useLayoutEffect(() => {
    if (focusKey && !isRevealing) model.arrive(focusKey);
  }, [focusKey, isRevealing, model]);
  const choose = useCallback(
    (key: string) => {
      model.choose(key);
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
  const hold = useCallback(() => model.choose(boxKey), [boxKey, model]);
  const hidden = useContext(ChatFindState) === "thread";
  const style = useMemo<CSSProperties>(
    () => ({ ...FRAME, left, zIndex: isActive ? 2 : 1, visibility: hidden ? "hidden" : undefined }),
    [isActive, left, hidden],
  );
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
  /** For threads whose text was not found: the row the reader was at when they opened. */
  private readonly fallbacks = new Map<string, { messageId: string; offset: number }>();
  /** Those that stand at such a row now. They are one pile: none has a place of its own. */
  private readonly piled = new Set<string>();
  private readonly places: ThreadPlaces;
  private lift = 0;
  private tops: ReadonlyMap<string, number> = new Map();
  /**
   * How far all boxes stand above their places, or below them when it is negative. It lets the
   * reader see boxes that go past an end of the chat, and goes away as the chat scrolls.
   */
  private pan = 0;
  /** The part of it that brought the box of the user's choice into view. */
  private panForChosen = 0;
  /** The box the user has just opened or clicked, until all of it is in view. */
  private chosen: string | null = null;
  /** How much the content has grown that the chat has yet to scroll by. */
  private grown = 0;
  /**
   * Resized after the chat grew. Its observer then runs again in the same frame, after the one that
   * keeps the chat at its end, so the boxes are drawn where the chat has scrolled to.
   */
  private readonly echo = document.createElement("div");
  /** When the wheel last scrolled the text of a box. */
  private lastInnerWheel = Number.NEGATIVE_INFINITY;
  /** The box that has the cursor, or had it when its field left the document. */
  private cursorKey: string | null = null;
  private held: { key: string; moved: number } | null = null;
  /** Where the active box was that has just been put away. */
  private leftAt: number | null = null;
  /** The box after it, or else before it. */
  private leftNeighbour: string | null = null;
  /** The one of the pile that was active last: it has the pile's place when the reader is back. */
  private lastPiled: string | null = null;
  private isPointing = false;
  private placedKey: string | null = null;
  private placedKeys = "";
  private view = { scrollTop: 0, viewHeight: 0, contentHeight: 0 };
  /** The one the texts were last looked up in. */
  private measuredView = this.view;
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
    const input = (event: Event) => {
      if (event.timeStamp !== this.lastInnerWheel) this.lastInput = performance.now();
    };
    const press = (event: PointerEvent) => {
      this.isPointing = true;
      this.isPressed = !(event.target instanceof Node && this.host.contains(event.target));
      if (!(event.target instanceof Element && event.target.closest("[data-chat-find-widget]"))) {
        this.closeEmptyOutside(event.target);
      }
      this.cursorKey = this.keyAt(event.target);
    };
    const focusIn = (event: FocusEvent) => {
      this.cursorKey = this.keyAt(event.target);
      // Reached with the keyboard. Under the mouse nothing moves before the click is done.
      if (this.cursorKey === null || this.isPointing) return;
      this.show(this.cursorKey);
      this.write(this.boxes(), this.getChat().activeKey, true);
    };
    const release = () => {
      this.isPointing = false;
      this.isPressed = false;
    };
    const scroll = () => this.handleScroll();
    const wheelBeside = (event: WheelEvent) => {
      if (!(event.target instanceof Node && this.host.contains(event.target))) {
        this.handleWheel(event, false);
      }
    };
    const wheelOver = (event: WheelEvent) => {
      if (!this.handleWheel(event, true)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    // Only over the boxes: a listener that may stop the wheel makes the browser wait for it.
    this.host.addEventListener("wheel", wheelOver, { passive: false });
    scroller.addEventListener("wheel", wheelBeside, { passive: true });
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
    Object.assign(this.echo.style, { position: "absolute", height: "0px" });
    this.host.append(this.echo);
    observer.observe(this.echo);
    this.stop = () => {
      this.host.removeEventListener("wheel", wheelOver);
      scroller.removeEventListener("wheel", wheelBeside);
      this.echo.remove();
      setLaneFade(scroller, 0);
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
      if (key === this.placedKey) {
        this.leftAt = this.anchors.get(key)?.top ?? null;
        this.leftNeighbour = this.neighbourOf(key);
      }
      this.frames.delete(key);
      this.fallbacks.delete(key);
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

  private neighbourOf(key: string): string | null {
    const order = [...this.tops].toSorted((one, other) => one[1] - other[1]).map(([each]) => each);
    const at = order.indexOf(key);
    return at < 0 ? null : (order[at + 1] ?? order[at - 1] ?? null);
  }

  /** The user's own choice: scrolling takes the active place from it only after a while. */
  private hold(key: string): void {
    this.held = { key, moved: 0 };
  }

  /** The user clicked the box or wrote in it: it stays the active one, and all of it shows. */
  choose(key: string): void {
    this.hold(key);
    this.chosen = key;
    if (key === this.getChat().activeKey) this.place();
  }

  /** The field of a new thread made way for that of the started one. */
  takeCursor(key: string): void {
    if (this.cursorKey === key) this.focus(key);
  }

  focus(key: string, leavesCursor = false, shows = true): void {
    this.hold(key);
    if (shows) this.chosen = key;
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
    this.chosen = key;
    this.update();
  }

  private isAnchorInView(key: string): boolean {
    const { scrollTop, viewHeight } = this.view;
    const top = this.anchors.get(key)?.top;
    return top !== undefined && top >= scrollTop && top < scrollTop + viewHeight;
  }

  /** Under the pile if the reader sees that, or else a third of the way down the chat. */
  private standAtReader(key: string): void {
    const { scrollTop, viewHeight } = this.view;
    const ends = [...this.piled].flatMap((each) =>
      each !== key && this.isInView(each)
        ? [(this.tops.get(each) ?? 0) - this.pan + (this.heights.get(each) ?? 0) + MARGIN_GAP]
        : [],
    );
    const top = ends.length > 0 ? Math.max(...ends) : scrollTop + viewHeight / 3;
    this.movePile(this.insideView(key, top), key);
  }

  /** The height in the content closest to `top` at which all of the box is in view. */
  private insideView(key: string, top: number): number {
    const { scrollTop, viewHeight } = this.view;
    const height = this.heights.get(key) ?? 0;
    const lowest = scrollTop + viewHeight - MARGIN_GAP - height;
    return Math.max(scrollTop + MARGIN_GAP, Math.min(lowest, top));
  }

  /** Puts the pile at this height in the content, and `joining` on it. */
  private movePile(top: number, joining?: string): void {
    const at = this.rows.getBoundingClientRect().top + top;
    const row = [...this.rows.querySelectorAll<HTMLElement>("[data-message-id]")].findLast(
      (candidate) => candidate.getBoundingClientRect().top <= at,
    );
    if (!row) return;
    const { messageId = "" } = row.dataset;
    const place = { messageId, offset: at - row.getBoundingClientRect().top };
    if (joining) this.piled.add(joining);
    for (const key of this.piled) {
      this.fallbacks.set(key, place);
      this.anchors.set(key, { top, left: 0 });
    }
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
    const { activeKey } = this.getChat();
    const before = activeKey === null ? undefined : this.anchors.get(activeKey)?.top;
    this.measure();
    if (activeKey !== null && before !== undefined) this.leaveOldPlace(activeKey, before);
    this.place();
  }

  /**
   * The text of the active box is somewhere else in the chat, as when a part of a page above it was
   * closed. What brought the box into view at the old place would keep it away from the new one.
   */
  private leaveOldPlace(activeKey: string, before: number): void {
    const now = this.anchors.get(activeKey)?.top;
    if (this.panForChosen === 0 || now === undefined || Math.abs(now - before) < 1) return;
    this.pan -= this.panForChosen;
    this.panForChosen = 0;
    if (this.held?.key === activeKey && this.isAnchorInView(activeKey)) this.chosen = activeKey;
  }

  private readView(): void {
    const { rows, scroller } = this;
    const previous = this.view;
    this.view = {
      scrollTop: scroller.scrollTop,
      viewHeight: scroller.clientHeight,
      contentHeight: rows.offsetHeight,
    };
    if (previous.viewHeight > 0 && this.view.viewHeight > 0) {
      this.grown += Math.max(0, this.view.contentHeight - previous.contentHeight);
      this.travel(this.view.scrollTop - previous.scrollTop);
    }
    const most = Math.min(MAX_HEIGHT, this.view.viewHeight - 2 * MARGIN_GAP);
    this.host.style.setProperty("--thread-max-height", `${Math.max(120, most)}px`);
  }

  private measure(): void {
    const { boxes, threads } = this.getChat();
    const origin = this.rows.getBoundingClientRect();
    this.measuredView = this.view;
    this.anchors = new Map();
    this.piled.clear();
    for (const box of boxes) {
      const place = this.places.find(box, threads);
      if (place?.isExact) this.fallbacks.delete(box.key);
      // A message or a page can be many windows long, so its start is no place for the box when the
      // reader is somewhere else in it.
      const fallback = this.fallbackTop(box.key);
      if (fallback !== null) {
        this.piled.add(box.key);
        this.anchors.set(box.key, { top: fallback - origin.top, left: 0 });
      } else if (place) {
        const { left, top } = place.rect;
        this.anchors.set(box.key, {
          top: top - origin.top - HEADER_INSET,
          left: left - origin.left,
        });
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

  private place(slides = true): void {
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
    this.leftNeighbour = null;
    this.arrange(activeKey, slides);
  }

  private arrange(activeKey: string | null, slides: boolean): void {
    const chosen = this.chosen === activeKey ? activeKey : null;
    if (chosen) this.settleChosen(chosen);
    const boxes = this.boxes();
    const keys = boxes.flatMap(({ anchor, key }) => (anchor ? [key] : [])).join("\n");
    const isRearranged = activeKey !== this.placedKey || keys !== this.placedKeys;
    const active = boxes.find(({ key }) => key === activeKey);
    if (isRearranged || chosen) this.lift = active ? liftOf(active, this.view) : 0;
    else this.lift = this.liftWithOthers(boxes, active);
    this.placedKey = activeKey;
    this.placedKeys = keys;
    this.tops = stackBoxes(boxes, { key: activeKey, lift: this.lift });
    this.chosen = null;
    if (chosen) this.show(chosen);
    if (activeKey && this.piled.has(activeKey)) this.lastPiled = activeKey;
    this.write(boxes, activeKey, isRearranged || (slides && chosen !== null));
  }

  /**
   * The lift of a box that is active already. It does not grow while that would keep others above
   * the window: the reader scrolls up to get to them.
   */
  private liftWithOthers(boxes: readonly MarginBox[], active: MarginBox | undefined): number {
    const lift = active ? liftOf(active, this.view) : 0;
    if (!active || lift <= this.lift) return lift;
    const windowTop = this.view.scrollTop + this.pan;
    return hidesPushedBox(boxes, { key: active.key, lift }, windowTop) ? this.lift : lift;
  }

  /** The chosen box goes beside its text. One of the pile has none: it stays where it is. */
  private settleChosen(key: string): void {
    if (key === this.placedKey && this.isWhole(key)) return;
    const top = this.tops.get(key);
    if (this.piled.has(key) && top !== undefined && this.isInView(key)) {
      this.movePile(this.insideView(key, top - this.pan));
    }
    this.pan = 0;
    this.panForChosen = 0;
  }

  /** Moves all boxes so far that this one is in view. */
  private show(key: string): void {
    const top = this.tops.get(key);
    if (top === undefined) return;
    const height = this.heights.get(key) ?? 0;
    const pan = panToShow({ top, height }, this.pan, this.view);
    if (pan === this.pan) return;
    this.pan = pan;
    this.panForChosen = pan;
  }

  /** Whether all of the box is in view, as far as it was measured and placed. */
  private isWhole(key: string): boolean {
    const top = this.tops.get(key);
    if (top === undefined) return false;
    const height = this.heights.get(key) ?? 0;
    return Math.abs(panToShow({ top, height }, this.pan, this.view) - this.pan) < 1;
  }

  /** The most and the least the boxes can be moved. */
  private limits(boxes: readonly MarginBox[]): { up: number; down: number } {
    const { up, down } = reachOf(boxes, this.tops, this.view.contentHeight);
    return { up: Math.min(up, this.panForChosen), down: Math.max(down, this.panForChosen) };
  }

  private write(boxes: readonly MarginBox[], activeKey: string | null, slides: boolean): void {
    if (slides) this.slide();
    const tops = stackBoxes(boxes, { key: activeKey, lift: this.lift });
    this.tops = tops;
    const { down, up } = this.limits(boxes);
    this.pan = Math.max(up, Math.min(down, this.pan));
    for (const { anchor, key } of boxes) {
      const frame = this.frames.get(key);
      if (!frame) continue;
      const top = tops.get(key);
      // Not `visibility`: a box the user types in keeps the cursor while its text is away.
      frame.style.opacity = top === undefined ? "0" : "1";
      frame.style.pointerEvents = top === undefined ? "none" : "auto";
      if (top === undefined || !anchor) continue;
      frame.style.top = `${anchor.top}px`;
      frame.style.setProperty("--offset", `${top - this.pan - anchor.top}px`);
    }
    this.fade(boxes);
  }

  private fade(boxes: readonly MarginBox[]): void {
    const windowEnd = this.view.scrollTop + this.view.viewHeight + this.pan;
    setLaneFade(this.scroller, fadeBelow(boxes, this.tops, windowEnd, FADE_HEIGHT));
  }

  /** The chat scrolled. */
  private travel(distance: number): void {
    if (distance === 0) return;
    const { contentHeight, scrollTop, viewHeight } = this.view;
    const isAtEnd = scrollTop + viewHeight >= contentHeight - 1;
    const followed = isAtEnd && !this.isByUser() ? Math.min(distance, this.grown) : 0;
    this.grown = 0;
    if (followed <= 0) {
      this.pan = easePan(this.pan, distance);
      this.panForChosen = easePan(this.panForChosen, distance);
      return;
    }
    // The agent writes, and the chat stays at its end. Boxes past that end, and those without a
    // text, do not go up with it: the reader may be in the middle of one.
    const eased = this.pan > 0 ? Math.min(this.pan, followed) : 0;
    this.pan -= eased;
    this.panForChosen = easePan(this.panForChosen, eased);
    const rest = followed - eased;
    const [first] = this.piled;
    const top = first === undefined ? undefined : this.anchors.get(first)?.top;
    if (rest === 0 || top === undefined) return;
    if ([...this.piled].some((key) => this.wasInView(key, scrollTop - distance))) {
      this.movePile(top + rest);
    }
  }

  private wasInView(key: string, scrollTop: number): boolean {
    const top = this.tops.get(key);
    if (top === undefined) return false;
    const start = top - this.pan - scrollTop;
    return start < this.view.viewHeight && start + (this.heights.get(key) ?? 0) > 0;
  }

  private isByUser(): boolean {
    return this.isPressed || performance.now() - this.lastInput < INPUT_MS;
  }

  /**
   * Where the chat does not scroll any further, the wheel goes on to the boxes past that end. Over
   * a box it first scrolls the text in it, and moves the boxes back before it scrolls the chat.
   * True when it moved them.
   */
  private handleWheel(event: WheelEvent, isOverBox: boolean): boolean {
    if (event.ctrlKey || event.deltaY === 0) return false;
    const { deltaMode, deltaY, target, timeStamp } = event;
    const unit = [1, WHEEL_LINE, this.view.viewHeight][deltaMode] ?? 1;
    const distance = deltaY * unit;
    if (isOverBox) {
      const isSameGesture = timeStamp - this.lastInnerWheel < GESTURE_MS;
      if (canScrollInside(target, this.host, distance)) {
        this.lastInnerWheel = timeStamp;
        return false;
      }
      // The end of a long answer does not carry the boxes away with it.
      if (isSameGesture) {
        this.lastInnerWheel = timeStamp;
        return true;
      }
    }
    const { clientHeight, scrollHeight, scrollTop } = this.scroller;
    const boxes = this.boxes();
    const limits = this.limits(boxes);
    const isAtEnd = scrollTop + clientHeight >= scrollHeight - 1;
    const goesDown = distance > 0;
    let limit: number | null = null;
    if (goesDown && isAtEnd) limit = Math.max(this.pan, limits.down);
    else if (!goesDown && scrollTop <= 0) limit = Math.min(this.pan, limits.up);
    else if (isOverBox && (goesDown ? this.pan < 0 : this.pan > 0)) limit = 0;
    if (limit === null) return false;
    const wanted = this.pan + distance;
    const pan = goesDown ? Math.min(limit, wanted) : Math.max(limit, wanted);
    if (pan === this.pan) return false;
    this.pan = pan;
    this.panForChosen = goesDown
      ? Math.max(this.panForChosen, Math.min(0, pan))
      : Math.min(this.panForChosen, Math.max(0, pan));
    this.stopSliding();
    this.write(boxes, this.getChat().activeKey, false);
    return true;
  }

  private stopSliding(): void {
    clearTimeout(this.slideTimer);
    this.host.removeAttribute(SLIDING);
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
    const neighbour = boxes.find(
      ({ anchor, key }) => key === this.leftNeighbour && anchor?.top === this.leftAt,
    );
    let next =
      neighbour?.key ?? closestBox(boxes, this.leftAt ?? readingLine(this.view), activeKey);
    if (!neighbour && next && this.lastPiled && this.piled.has(next)) {
      if (this.piled.has(this.lastPiled)) next = this.lastPiled;
    }
    if (!next || next === activeKey) return false;
    // It takes over the place of the one that was put away, also while the reader scrolls a little.
    if (this.leftAt !== null) this.hold(next);
    activate(next);
    return true;
  }

  private handleScroll(): void {
    const moved = this.readScroll();
    if (this.held && this.isByUser()) this.held.moved += moved;
    // A message far away comes into the document while the chat scrolls, and leaves it.
    if (this.getChat().boxes.some(({ key }) => !this.places.isHeld(key))) this.requestMeasure();
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.settle(), SETTLE_MS);
    if (this.held && (this.held.moved < HOLD_PIXELS || this.isTyping(this.held.key))) return;
    this.held = null;
    this.follow(this.boxes());
  }

  /** How far the chat scrolled since the last time. The boxes that do not go with it are placed. */
  private readScroll(): number {
    const { scrollTop } = this.view;
    const { pan } = this;
    const [first] = this.piled;
    const pileTop = first === undefined ? undefined : this.anchors.get(first)?.top;
    // The height too: the chat has often grown just before it scrolled.
    this.readView();
    const distance = this.view.scrollTop - scrollTop;
    const hasMovedPile = first !== undefined && this.anchors.get(first)?.top !== pileTop;
    if (this.pan !== pan || hasMovedPile) {
      this.write(this.boxes(), this.getChat().activeKey, false);
    } else if (distance !== 0) {
      this.fade(this.boxes());
    }
    return Math.abs(distance);
  }

  /** Scrolling left more or less room under the active box: it stands as close to its text as fits. */
  private settle(): void {
    this.readScroll();
    // The reader is at boxes past the end, which would move away.
    if (this.pan !== 0) return;
    const boxes = this.boxes();
    const { activeKey } = this.getChat();
    const active = boxes.find(({ key }) => key === activeKey);
    const lift = this.liftWithOthers(boxes, active);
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
    if (entries.every(({ target }) => target === this.echo)) {
      this.readScroll();
      return;
    }
    const previous = this.measuredView;
    const { activeKey } = this.getChat();
    const showedActive =
      activeKey !== null && this.held?.key === activeKey && this.isWhole(activeKey);
    this.readView();
    const { contentHeight, viewHeight } = this.view;
    if (viewHeight === 0) return;
    const isWindow = previous.viewHeight !== viewHeight;
    const isBox = entries.some(({ target }) => target.hasAttribute("data-thread-frame"));
    if (!isWindow && !isBox && previous.contentHeight === contentHeight) return;
    this.measure();
    if (isWindow || isBox || contentHeight < previous.contentHeight) {
      // The answer in it got longer, or the window lower.
      if (showedActive && !this.isWhole(activeKey)) this.chosen = activeKey;
      this.place(false);
    }
    // The chat grew or shrank around the boxes: each stays where it is beside its text.
    else this.write(this.boxes(), activeKey, false);
    if (contentHeight > previous.contentHeight) {
      this.echo.style.height = this.echo.style.height === "0px" ? "1px" : "0px";
    }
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

/** Whether something in a box can still scroll by this wheel, like a long thread or a long reply. */
function canScrollInside(target: EventTarget | null, host: HTMLElement, distance: number): boolean {
  for (
    let element = target instanceof Element ? target : null;
    element && element !== host;
    element = element.parentElement
  ) {
    const rest =
      distance > 0
        ? element.scrollHeight - element.clientHeight - element.scrollTop
        : element.scrollTop;
    if (rest < 1) continue;
    const { overflowY } = getComputedStyle(element);
    if (overflowY === "auto" || overflowY === "scroll") return true;
  }
  return false;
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
