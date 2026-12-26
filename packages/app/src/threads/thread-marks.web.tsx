import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import MessageSquare from "lucide-react-native/icons/message-square-text";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";
import { CHAT_ROWS_ATTRIBUTE } from "@/chat-rail/shift.web";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { useMessageThreads, useOpenThreadActions, type MessageThread } from "./context";
import { spreadMarks } from "./placement";
import { quoteRange } from "./quote-range";
import { lightText, OPEN_THREAD_HIGHLIGHT, THREAD_HIGHLIGHT } from "./thread-highlight.web";
import { THREAD_ROOT_SELECTOR } from "./thread-root.web";

const ThemedMark = withUnistyles(MessageSquare);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const newIcon = (theme: Theme) => ({ color: theme.colors.accentBright });

/**
 * The threads of one message: its selections stay lit, with a mark beside each in the margin. A
 * long message is several rows; the row a selection starts in draws it.
 */
export function ThreadMarks({ messageId }: { messageId: string }) {
  const threads = useMessageThreads(messageId);
  return threads.length > 0 ? <Marks messageId={messageId} threads={threads} /> : null;
}

function Marks({ messageId, threads }: { messageId: string; threads: readonly MessageThread[] }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const layerStyle = useMarkLayer(layerRef);
  const [tops, setTops] = useState<ReadonlyMap<string, number>>(new Map());
  useLayoutEffect(() => {
    const layer = layerRef.current;
    const row = layer?.closest<HTMLElement>("[data-message-id]");
    const root = layer?.closest<HTMLElement>(THREAD_ROOT_SELECTOR);
    if (!layer || !row || !root) return;
    let unpaint: Array<() => void> = [];
    const draw = () => {
      for (const clear of unpaint) clear();
      unpaint = [];
      const rows = findMessageRows(root, messageId);
      const top = layer.getBoundingClientRect().top;
      const next = new Map<string, number>();
      for (const thread of threads) {
        const range = quoteRange(rows, thread.anchor);
        if (!range || !row.contains(range.startContainer)) continue;
        const name = thread.isOpen ? OPEN_THREAD_HIGHLIGHT : THREAD_HIGHLIGHT;
        unpaint.push(lightText(name, range, thread.id));
        const first = range.getClientRects()[0];
        if (first && thread.hasMark) next.set(thread.id, first.top - top + first.height / 2);
      }
      const spread = spreadMarks(next, MARK_SIZE);
      setTops((current) => (sameTops(current, spread) ? current : spread));
    };
    draw();
    // Text that streams, wraps or unfolds moves the selection.
    const observer = new ResizeObserver(draw);
    observer.observe(row);
    return () => {
      observer.disconnect();
      for (const clear of unpaint) clear();
    };
  }, [messageId, threads]);
  return (
    <div ref={layerRef} data-paseo-markdown-ignore="true" style={layerStyle}>
      {threads.map((thread) => {
        const top = tops.get(thread.id);
        return thread.hasMark && top !== undefined ? (
          <ThreadMark key={thread.id} threadId={thread.id} isNew={thread.isNew} top={top} />
        ) : null;
      })}
    </div>
  );
}

function sameTops(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>) {
  return left.size === right.size && [...left].every(([id, top]) => right.get(id) === top);
}

/** Opens its thread, or puts it away again. */
export function ThreadMark({
  threadId,
  isNew,
  top,
}: {
  threadId: string;
  isNew: boolean;
  top: number;
}) {
  const { t } = useTranslation();
  const { toggleThread } = useOpenThreadActions();
  const press = useCallback(() => toggleThread(threadId), [toggleThread, threadId]);
  const frame = useMemo(
    () =>
      ({
        position: "absolute",
        top: top - MARK_SIZE / 2,
        right: 0,
        pointerEvents: "auto",
      }) as const,
    [top],
  );
  return (
    <div style={frame}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={t("threads.open")}
        onPress={press}
        style={styles.mark}
        testID={`thread-mark-${threadId}`}
      >
        <ThemedMark size={MARK_ICON} uniProps={isNew ? newIcon : mutedIcon} />
      </PressHighlight>
    </div>
  );
}

export const MARK_SIZE = 22;
const MARK_ICON = 13;
const MARK_GAP = 2;

/**
 * Beside the text, in the margin: a mark never moves a line. Where the margin is narrower than a
 * mark, such as on a phone, the marks move in until their icon shows whole.
 */
export function useMarkLayer(layerRef: RefObject<HTMLElement | null>): CSSProperties {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    const text = layerRef.current?.parentElement;
    const rows = text?.closest<HTMLElement>(`[${CHAT_ROWS_ATTRIBUTE}]`);
    const scroller = rows?.parentElement;
    if (!text || !rows || !scroller) return;
    const measure = () => {
      // Against the rows, which slide with the text while a box opens or closes.
      const textRight = text.getBoundingClientRect().right - rows.getBoundingClientRect().left;
      const iconRight = textRight + MARK_GAP + (MARK_SIZE + MARK_ICON) / 2 + 1;
      setInset(Math.max(0, iconRight - scroller.clientWidth));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [layerRef]);
  return useMemo(() => ({ ...MARK_LAYER, right: inset - MARK_SIZE - MARK_GAP }), [inset]);
}

const MARK_LAYER = {
  position: "absolute",
  top: 0,
  bottom: 0,
  width: MARK_SIZE,
  pointerEvents: "none",
  userSelect: "none",
} as const;

const styles = StyleSheet.create((theme) => ({
  mark: {
    width: MARK_SIZE,
    height: MARK_SIZE,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
}));
