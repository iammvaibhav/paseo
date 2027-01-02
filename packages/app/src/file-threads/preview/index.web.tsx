import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import MessageSquare from "lucide-react-native/icons/message-square";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { Button } from "@/components/ui/button";
import { FloatingSurface } from "@/components/ui/floating";
import { getOverlayRoot } from "@/lib/overlay-root";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { Theme } from "@/styles/theme";
import { anchorOfRange } from "@/threads/quote-range";
import { createPointTest, LIT_TEXT_STYLE, observeThreadClicks } from "@/threads/thread-clicks.web";
import { threadToOpen } from "@/threads/thread-turns";
import { focusReply } from "../focus-reply.web";
import { StartThreadChip } from "../start-chip.web";
import { ThreadView } from "../thread-view";
import { rangeOf, selectedText, type ThreadLines } from "../lines";
import { NewFileThread } from "../new-thread";
import type { FileComments } from "../use-file-comments";
import { RenderedWords } from "./rendered.web";
import type { PreviewCommentsProps } from "./types";
import { findSelection, sourceWords } from "./words";

const HIGHLIGHT = "paseo-file-thread";
const NEW_COMMENT = "new";
const BOX_MAX_WIDTH = 480;
const MARK_SIZE = 24;
const GAP = 6;

/** Where a commented passage is, relative to the document. */
interface Place {
  top: number;
  bottom: number;
}

const HighlightStyle = withUnistyles(({ color }: { color?: string }) => (
  <style>{`::highlight(${HIGHLIGHT}) { background-color: color-mix(in srgb, ${color} 22%, transparent); } ${LIT_TEXT_STYLE}`}</style>
));
const accentColor = (theme: Theme) => ({ color: theme.colors.accent });

/**
 * Comments on a rendered Markdown document: selecting text offers one, and a commented passage is
 * lit, with a mark beside it that opens the thread. A comment is on source lines, so it is the
 * same thread in the Source view and in VS Code.
 */
export function PreviewComments({ comments, source, children }: PreviewCommentsProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={rootRef} style={ROOT}>
      <div ref={contentRef}>{children()}</div>
      {comments ? (
        <CommentLayer
          comments={comments}
          source={source}
          rootRef={rootRef}
          contentRef={contentRef}
        />
      ) : null}
    </div>
  );
}

function CommentLayer({
  comments,
  source,
  rootRef,
  contentRef,
}: {
  comments: FileComments;
  source: string;
  rootRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
}) {
  const { visible, composing, compose, composeOrContinue, cancelCompose, target, model, show } =
    comments;
  const words = useMemo(() => sourceWords(source), [source]);
  const [openId, setOpenId] = useState<string | null>(null);
  const { places, findThreads } = usePlaces({ visible, composing, words, rootRef, contentRef });
  /** The thread a click on its text opened, and whether its field takes the cursor. */
  const [clicked, setClicked] = useState<{ threadId: string; byTouch: boolean } | null>(null);

  useEffect(() => {
    if (target) setOpenId(target.threadId);
  }, [target]);
  const boxId = composing ? NEW_COMMENT : openId;
  const place = boxId ? places.get(boxId) : undefined;
  const close = useCallback(() => {
    setOpenId(null);
    cancelCompose();
  }, [cancelCompose]);
  const toggle = useCallback(
    (threadId: string) => {
      cancelCompose();
      setOpenId((current) => (current === threadId ? null : threadId));
    },
    [cancelCompose],
  );
  const openThreadsAt = useStableEvent(
    (ids: readonly string[], { byTouch }: { byTouch: boolean }) => {
      const found = model.threads.flatMap(({ id }) => (ids.includes(id) ? [id] : []));
      const threadId = threadToOpen(found, (id) => !composing && id === openId);
      if (!threadId) return;
      cancelCompose();
      setOpenId(threadId);
      setClicked({ threadId, byTouch });
    },
  );
  const isOpenThread = useStableEvent((id: string) => id === openId);
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    return observeThreadClicks({
      element: content,
      findThreads,
      isOpen: isOpenThread,
      onClick: openThreadsAt,
    });
  }, [contentRef, findThreads, isOpenThread, openThreadsAt]);
  const keepsOpen = useCallback(
    ({ clientX, clientY }: PointerEvent) =>
      boxId !== null && findThreads(clientX, clientY).includes(boxId),
    [boxId, findThreads],
  );
  const readLines = useCallback(
    (range: Range): ThreadLines | null => {
      const content = contentRef.current;
      if (!content) return null;
      const bounds = content.getBoundingClientRect();
      const lines =
        RenderedWords.read(content, words)?.linesOf(range) ??
        // Too long to line up word by word: the text itself says where it is.
        findSelection(
          words,
          range.toString(),
          (range.getBoundingClientRect().top - bounds.top) / Math.max(1, bounds.height),
        );
      const selected = anchorOfRange([content], range);
      return lines && { ...lines, ...(selected ? { selected: selectedText(selected) } : {}) };
    },
    [contentRef, words],
  );
  const start = useCallback(
    (range: Range) => {
      const lines = readLines(range);
      if (lines) compose(lines);
      window.getSelection()?.removeAllRanges();
    },
    [compose, readLines],
  );
  const startByKey = useCallback(
    (range: Range, body?: string) => {
      const lines = readLines(range);
      if (lines) composeOrContinue(lines, body);
      window.getSelection()?.removeAllRanges();
    },
    [composeOrContinue, readLines],
  );
  const openThread = visible.find((thread) => thread.id === openId);
  const getRoot = useCallback(() => rootRef.current, [rootRef]);
  const getContent = useCallback(() => contentRef.current, [contentRef]);

  return (
    <div data-paseo-markdown-ignore="true">
      <HighlightStyle uniProps={accentColor} />
      {visible.map((thread) => {
        const at = places.get(thread.id);
        return at ? <Mark key={thread.id} thread={thread} top={at.top} onPress={toggle} /> : null;
      })}
      <StartThreadChip
        getRoot={getRoot}
        getContent={getContent}
        onPress={start}
        onShortcut={startByKey}
        offersPrompts
      />
      {place && (composing || openThread) ? (
        <CommentBox
          key={boxId}
          top={place.bottom + GAP}
          reveal={target?.threadId === boxId ? target?.revision : undefined}
          takesCursor={
            (target?.threadId === boxId && target?.takesCursor === true) ||
            (clicked?.threadId === boxId && !clicked?.byTouch)
          }
          keepsOpen={keepsOpen}
          onClose={close}
        >
          {composing ? (
            <NewFileThread
              range={composing}
              model={model}
              onClose={cancelCompose}
              onCreated={show}
            />
          ) : null}
          {!composing && openThread ? <ThreadView thread={openThread} model={model} /> : null}
        </CommentBox>
      ) : null}
    </div>
  );
}

/** Finds and lights each commented passage, again whenever the document is laid out anew. */
function usePlaces(input: {
  visible: readonly DocThread[];
  composing: FileComments["composing"];
  words: ReturnType<typeof sourceWords>;
  rootRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
}): {
  places: ReadonlyMap<string, Place>;
  /** The threads whose lit text is at this point of the window. */
  findThreads(x: number, y: number): string[];
} {
  const { visible, composing, words, rootRef, contentRef } = input;
  const [places, setPlaces] = useState<ReadonlyMap<string, Place>>(NO_PLACES);
  const litRef = useRef<ReadonlyArray<{ id: string; range: Range }>>([]);
  const findThreads = useCallback((x: number, y: number) => {
    if (litRef.current.length === 0) return [];
    const isAt = createPointTest(x, y);
    return litRef.current.flatMap(({ id, range }) =>
      id !== NEW_COMMENT && isAt(range) ? [id] : [],
    );
  }, []);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const content = contentRef.current;
    const passages = [
      ...visible.map((thread) => ({ id: thread.id, lines: rangeOf(thread) })),
      ...(composing ? [{ id: NEW_COMMENT, lines: composing }] : []),
    ];
    if (!root || !content || passages.length === 0) {
      setPlaces(NO_PLACES);
      return;
    }
    let rendered: RenderedWords | null = null;
    let clear = () => {};
    const draw = () => {
      clear();
      const ranges = passages.flatMap(({ id, lines }) => {
        const range = rendered?.rangeOf(lines);
        return range ? [{ id, range }] : [];
      });
      litRef.current = ranges;
      clear = paint(ranges.map(({ range }) => range));
      const origin = root.getBoundingClientRect().top;
      setPlaces(
        new Map(
          ranges.map(({ id, range }) => {
            const rect = range.getBoundingClientRect();
            return [id, { top: rect.top - origin, bottom: rect.bottom - origin }];
          }),
        ),
      );
    };
    const read = () => {
      rendered = RenderedWords.read(content, words);
      draw();
    };
    read();
    // Images, unfolded sections and late-rendered fences move the text; new text replaces nodes.
    const resized = new ResizeObserver(draw);
    resized.observe(content);
    let request = 0;
    const changed = new MutationObserver(() => {
      cancelAnimationFrame(request);
      request = requestAnimationFrame(read);
    });
    changed.observe(content, { childList: true, characterData: true, subtree: true });
    return () => {
      cancelAnimationFrame(request);
      resized.disconnect();
      changed.disconnect();
      clear();
      litRef.current = [];
    };
  }, [composing, contentRef, rootRef, visible, words]);
  return { places, findThreads };
}

/** Lights the ranges until the returned function runs. Highlights change no layout. */
function paint(ranges: readonly Range[]): () => void {
  if (typeof Highlight === "undefined" || ranges.length === 0) return () => {};
  let highlight = CSS.highlights.get(HIGHLIGHT);
  if (!highlight) {
    highlight = new Highlight();
    CSS.highlights.set(HIGHLIGHT, highlight);
  }
  const owner = highlight;
  for (const range of ranges) owner.add(range);
  return () => {
    for (const range of ranges) owner.delete(range);
  };
}

function Mark({
  thread,
  top,
  onPress,
}: {
  thread: DocThread;
  top: number;
  onPress(threadId: string): void;
}) {
  const { t } = useTranslation();
  const press = useCallback(() => onPress(thread.id), [onPress, thread.id]);
  const style = useMemo(() => ({ ...MARK, top }), [top]);
  return (
    <div style={style}>
      <Button
        size="sm"
        variant="ghost"
        leftIcon={MessageSquare}
        accessibilityLabel={t("fileThreads.open")}
        onPress={press}
        testID={`file-thread-mark-${thread.id}`}
      />
    </div>
  );
}

/** The open thread, or the new one, below its passage. It scrolls with the document. */
function CommentBox({
  top,
  reveal,
  takesCursor,
  keepsOpen,
  onClose,
  children,
}: {
  top: number;
  /** Changes when the thread is picked from the list, which scrolls to it. */
  reveal: number | undefined;
  takesCursor: boolean;
  /** Whether a press outside leaves the box as it is: one on its own text does. */
  keepsOpen(press: PointerEvent): boolean;
  onClose(): void;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const style = useMemo(() => ({ ...FLOATING, ...BOX, top }), [top]);
  useEffect(() => {
    boxRef.current?.scrollIntoView({ block: reveal === undefined ? "nearest" : "center" });
  }, [reveal]);
  useEffect(() => {
    if (takesCursor) focusReply(boxRef.current);
  }, [reveal, takesCursor]);
  useEffect(() => {
    const isWriting = () =>
      [...(boxRef.current?.querySelectorAll("textarea") ?? [])].some((input) => input.value.trim());
    const pressOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || boxRef.current?.contains(event.target)) return;
      // The box's own menu is in the overlay root. Something half written stays.
      if (getOverlayRoot().contains(event.target) || isWriting() || keepsOpen(event)) return;
      onClose();
    };
    const pressEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    const box = boxRef.current;
    document.addEventListener("pointerdown", pressOutside);
    box?.addEventListener("keydown", pressEscape);
    return () => {
      document.removeEventListener("pointerdown", pressOutside);
      box?.removeEventListener("keydown", pressEscape);
    };
  }, [keepsOpen, onClose]);
  return (
    <div ref={boxRef} style={style} data-testid="file-thread-box">
      <FloatingSurface style={styles.box}>{children}</FloatingSurface>
    </div>
  );
}

const NO_PLACES: ReadonlyMap<string, Place> = new Map();
const ROOT = { position: "relative" } as const;
const FLOATING = { position: "absolute", zIndex: 2 } as const;
const BOX = {
  right: MARK_SIZE + GAP,
  width: `min(${BOX_MAX_WIDTH}px, 100% - ${(MARK_SIZE + GAP) * 2}px)`,
} as const;
const MARK = { position: "absolute", right: 2, zIndex: 1 } as const;

const styles = StyleSheet.create((theme) => ({
  // The card inside draws the border.
  box: { borderRadius: theme.borderRadius["2xl"], ...theme.shadow.lg },
}));
