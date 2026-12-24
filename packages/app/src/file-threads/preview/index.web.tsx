import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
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
import type { Theme } from "@/styles/theme";
import { ThreadView } from "@/threads/thread-view";
import { rangeOf } from "../lines";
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
const SELECTION_SETTLE_MS = 120;

/** Where a commented passage is, relative to the document. */
interface Place {
  top: number;
  bottom: number;
}

const HighlightStyle = withUnistyles(({ color }: { color?: string }) => (
  <style>{`::highlight(${HIGHLIGHT}) { background-color: color-mix(in srgb, ${color} 22%, transparent); }`}</style>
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
  const { visible, composing, compose, cancelCompose, target, model, show } = comments;
  const words = useMemo(() => sourceWords(source), [source]);
  const [openId, setOpenId] = useState<string | null>(null);
  const places = usePlaces({ visible, composing, words, rootRef, contentRef });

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
  const start = useCallback(
    (range: Range) => {
      const content = contentRef.current;
      if (!content) return;
      const bounds = content.getBoundingClientRect();
      const lines =
        RenderedWords.read(content, words)?.linesOf(range) ??
        // Too long to line up word by word: the text itself says where it is.
        findSelection(
          words,
          range.toString(),
          (range.getBoundingClientRect().top - bounds.top) / Math.max(1, bounds.height),
        );
      if (lines) compose(lines);
    },
    [compose, contentRef, words],
  );
  const openThread = visible.find((thread) => thread.id === openId);

  return (
    <div data-paseo-markdown-ignore="true">
      <HighlightStyle uniProps={accentColor} />
      {visible.map((thread) => {
        const at = places.get(thread.id);
        return at ? <Mark key={thread.id} thread={thread} top={at.top} onPress={toggle} /> : null;
      })}
      <CommentChip rootRef={rootRef} contentRef={contentRef} onPress={start} />
      {place && (composing || openThread) ? (
        <CommentBox
          key={boxId}
          top={place.bottom + GAP}
          reveal={target?.threadId === boxId ? target?.revision : undefined}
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
          {!composing && openThread ? <ThreadView thread={openThread} actions={model} /> : null}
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
}): ReadonlyMap<string, Place> {
  const { visible, composing, words, rootRef, contentRef } = input;
  const [places, setPlaces] = useState<ReadonlyMap<string, Place>>(NO_PLACES);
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
    };
  }, [composing, contentRef, rootRef, visible, words]);
  return places;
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

/** Offered at the end of a finished selection in the document. */
function CommentChip({
  rootRef,
  contentRef,
  onPress,
}: {
  rootRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  onPress(range: Range): void;
}) {
  const { t } = useTranslation();
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const rangeRef = useRef<Range | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isPressed = false;
    const update = () => {
      const root = rootRef.current;
      const range = isPressed ? null : selectedRange(contentRef.current);
      const last = range ? [...range.getClientRects()].at(-1) : undefined;
      rangeRef.current = range;
      if (!root || !last) {
        setPlace(null);
        return;
      }
      const origin = root.getBoundingClientRect();
      const left = Math.min(last.right - origin.left, origin.width - CHIP_WIDTH);
      setPlace({ left: Math.max(0, left), top: last.bottom - origin.top + GAP });
    };
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(update, SELECTION_SETTLE_MS);
    };
    const press = () => {
      isPressed = true;
    };
    const release = () => {
      isPressed = false;
      settle();
    };
    document.addEventListener("selectionchange", settle);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", settle);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
    };
  }, [contentRef, rootRef]);
  const press = useCallback(() => {
    const range = rangeRef.current;
    if (!range) return;
    onPress(range);
    window.getSelection()?.removeAllRanges();
    setPlace(null);
  }, [onPress]);
  const style = useMemo(() => ({ ...FLOATING, ...place }), [place]);
  if (!place) return null;
  return (
    <div style={style} onMouseDown={keepSelection}>
      <FloatingSurface style={styles.chip}>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={MessageSquare}
          onPress={press}
          testID="file-thread-start"
        >
          {t("review.comment.save")}
        </Button>
      </FloatingSurface>
    </div>
  );
}

function selectedRange(content: HTMLElement | null): Range | null {
  const selection = window.getSelection();
  if (!content || selection?.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!content.contains(range.commonAncestorContainer) || !range.toString().trim()) return null;
  return range.cloneRange();
}

/** Pressing the button must not clear the selection it is about. */
function keepSelection(event: MouseEvent) {
  event.preventDefault();
}

/** The open thread, or the new one, below its passage. It scrolls with the document. */
function CommentBox({
  top,
  reveal,
  onClose,
  children,
}: {
  top: number;
  /** Changes when the thread is picked from the list, which scrolls to it. */
  reveal: number | undefined;
  onClose(): void;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const style = useMemo(() => ({ ...FLOATING, ...BOX, top }), [top]);
  useEffect(() => {
    boxRef.current?.scrollIntoView({ block: reveal === undefined ? "nearest" : "center" });
  }, [reveal]);
  useEffect(() => {
    const isWriting = () =>
      [...(boxRef.current?.querySelectorAll("textarea") ?? [])].some((input) => input.value.trim());
    const pressOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || boxRef.current?.contains(event.target)) return;
      // The box's own menu is in the overlay root. Something half written stays.
      if (getOverlayRoot().contains(event.target) || isWriting()) return;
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
  }, [onClose]);
  return (
    <div ref={boxRef} style={style} data-testid="file-thread-box">
      <FloatingSurface style={styles.box}>{children}</FloatingSurface>
    </div>
  );
}

const NO_PLACES: ReadonlyMap<string, Place> = new Map();
const CHIP_WIDTH = 120;
const ROOT = { position: "relative" } as const;
const FLOATING = { position: "absolute", zIndex: 2 } as const;
const BOX = {
  right: MARK_SIZE + GAP,
  width: `min(${BOX_MAX_WIDTH}px, 100% - ${(MARK_SIZE + GAP) * 2}px)`,
} as const;
const MARK = { position: "absolute", right: 2, zIndex: 1 } as const;

const styles = StyleSheet.create((theme) => ({
  chip: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    ...theme.shadow.md,
  },
  box: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    padding: theme.spacing[1],
    ...theme.shadow.lg,
  },
}));
