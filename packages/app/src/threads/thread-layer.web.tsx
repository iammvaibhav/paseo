import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { StyleSheet } from "react-native-unistyles";
import type { DocThreadSubject } from "@getpaseo/protocol/doc-threads/types";
import { useActionHandler } from "@/actions";
import { createChatRailShift } from "@/chat-rail/shift.web";
import { useIsCompactFormFactor } from "@/constants/layout";
import { usePaneFocus } from "@/panels/pane-context";
import { getStreamItemMessageId } from "@/types/stream";
import { chatEdges, columnEdges } from "./chat-edges.web";
import {
  isWritten,
  useChatThreads,
  useOpenThreadActions,
  usePagePlaces,
  type ChatThreads,
} from "./context";
import { MarginHostContext } from "./margin-host";
import { selectedMessage } from "./message-selection.web";
import type { NewThread } from "./open-threads";
import type { PagePlaces } from "./page-places";
import { MARK_LANE, resolveBoxPlacement, type Box } from "./placement";
import { anchorOfRange } from "./quote-range";
import { START_THREAD_EVENT } from "./start-event";
import { StartButton } from "./start-button.web";
import { OPEN_THREAD_HIGHLIGHT, THREAD_HIGHLIGHT } from "./thread-highlight.web";
import type { ThreadLayerProps } from "./thread-layer-props";
import { ThreadMargin } from "./thread-margin.web";
import { aboutOf, placeIdOf, ThreadPlaces } from "./thread-places.web";
import { ThreadPopover } from "./thread-popover.web";
import { revealQuote } from "./thread-reveal.web";
import { ThreadSheet } from "./thread-sheet";

const DISPLAY_CONTENTS = { display: "contents" } as const;

/** Everything threads add to a chat's stream: starting one from a selection, and the open box. */
export function ThreadLayer(props: ThreadLayerProps) {
  const chat = useChatThreads();
  if (!chat) return props.children;
  return <ActiveThreadLayer {...props} chat={chat} />;
}

function ActiveThreadLayer({
  chat,
  children,
  ...stream
}: ThreadLayerProps & { chat: ChatThreads }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const isCompact = useIsCompactFormFactor();
  const { isInteractive } = usePaneFocus();
  const { startThread } = useOpenThreadActions();
  const pages = usePagePlaces();
  const streamRef = useRef(stream);
  streamRef.current = stream;

  const startFromSelection = useCallback((): boolean => {
    const thread = readSelection(rootRef.current, streamRef.current, pages);
    if (!thread || !startThread) return false;
    pages?.clearSelection();
    startThread(thread);
    return true;
  }, [pages, startThread]);
  useEffect(() => {
    const start = () => void startFromSelection();
    window.addEventListener(START_THREAD_EVENT, start);
    return () => window.removeEventListener(START_THREAD_EVENT, start);
  }, [startFromSelection]);
  useActionHandler(
    "paseo/thread.start",
    () => {
      if (!startFromSelection()) return { handled: false };
    },
    { enabled: isInteractive },
  );

  const getRoot = useCallback(() => rootRef.current, []);
  const getStream = useCallback(() => streamRef.current, []);
  const hasBoxes = chat.boxes.length > 0;
  const marginLeft = useMargin(host, hasBoxes && !isCompact);
  const isRevealing = useReveal(chat, pages, getRoot, getStream);
  const getBoxes = useCallback((): readonly Box[] => {
    const frames = [...(host?.querySelectorAll("[data-thread-frame]") ?? [])];
    if (popoverRef.current) frames.push(popoverRef.current);
    return frames.map((frame) => frame.getBoundingClientRect());
  }, [host]);

  return (
    <MarginHostContext.Provider value={setHost}>
      <div ref={rootRef} data-thread-root="" style={DISPLAY_CONTENTS}>
        <style>{`::highlight(${THREAD_HIGHLIGHT}) { background-color: ${styles.highlight.backgroundColor}; } ::highlight(${OPEN_THREAD_HIGHLIGHT}) { background-color: ${styles.openHighlight.backgroundColor}; }
[data-thread-frame="active"] > * { border-color: ${styles.active.borderColor} !important; outline: 1px solid ${styles.active.borderColor}; }`}</style>
        {children}
        {isCompact ? <ThreadSheet /> : null}
        {!isCompact && host && marginLeft !== null ? (
          <ThreadMargin
            key={chat.agentId}
            chat={chat}
            host={host}
            left={marginLeft}
            getRoot={getRoot}
            isRevealing={isRevealing}
          />
        ) : null}
        {!isCompact && hasBoxes && marginLeft === null && !isRevealing ? (
          <ActivePopover chat={chat} frameRef={popoverRef} getRoot={getRoot} />
        ) : null}
        <StartButton getRoot={getRoot} getBoxes={getBoxes} onStart={startFromSelection} />
      </div>
    </MarginHostContext.Provider>
  );
}

/**
 * Where the margin's boxes start, in the chat's content; null without room for them. While there
 * are any, the chat stands aside by what they need: once, not with every box.
 */
function useMargin(host: HTMLElement | null, isUsed: boolean): number | null {
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const rows = host?.parentElement;
    const scroller = rows?.parentElement;
    if (!isUsed || !rows || !scroller) return;
    const rail = createChatRailShift(rows);
    const measure = () => {
      const chat = chatEdges(scroller);
      // Hidden with its tab.
      if (chat.right <= chat.left) return;
      const column = columnEdges(rows, chat.left);
      const placement = resolveBoxPlacement({
        chat,
        column,
        gutter: Number.parseFloat(getComputedStyle(rows).paddingLeft),
      });
      const isBeside = placement.kind === "margin";
      rail.set(isBeside ? placement.shift : 0);
      setLeft(isBeside ? column.right - chat.left + MARK_LANE : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => {
      observer.disconnect();
      rail.release();
      setLeft(null);
    };
  }, [host, isUsed]);
  return left;
}

/**
 * Brings the text of a thread on screen that was opened from the list or its row: it may be
 * anywhere in the chat, loaded or not. True until it is there.
 */
function useReveal(
  { agentId, boxes, focus, serverId, threads }: ChatThreads,
  pages: PagePlaces | null,
  getRoot: () => HTMLElement | null,
  getStream: () => Omit<ThreadLayerProps, "children">,
): boolean {
  const [revealed, setRevealed] = useState<number | null>(null);
  const box = focus?.reveals ? boxes.find(({ key }) => key === focus.key) : undefined;
  const revision = box && focus ? focus.revision : null;
  useEffect(() => {
    if (!box || revision === null) return;
    const about = aboutOf(box, threads);
    if (!about) {
      setRevealed(revision);
      return;
    }
    const abort = new AbortController();
    void revealQuote({
      ...about,
      root: getRoot(),
      serverId,
      agentId,
      getStream,
      findInPage: () => pages?.find(about.subject.itemId, placeIdOf(box)) ?? null,
      signal: abort.signal,
    }).finally(() => {
      if (!abort.signal.aborted) setRevealed(revision);
    });
    return () => abort.abort();
    // A thread is revealed when it opens, not when a message changes it.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, revision, serverId]);
  return revision !== null && revealed !== revision;
}

/** The one open thread that a narrow window shows. */
function ActivePopover({
  chat,
  frameRef,
  getRoot,
}: {
  chat: ChatThreads;
  frameRef: RefObject<HTMLDivElement | null>;
  getRoot(): HTMLElement | null;
}) {
  const { activeKey, agentId, boxes, minimise, serverId, threads } = chat;
  const pages = usePagePlaces();
  const places = useMemo(() => new ThreadPlaces(getRoot, pages), [getRoot, pages]);
  const box = boxes.find(({ key }) => key === activeKey);
  const boxRef = useRef(box);
  boxRef.current = box;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const findPlace = useCallback(
    () => (boxRef.current ? places.find(boxRef.current, threadsRef.current) : null),
    [places],
  );
  const close = useCallback(() => {
    if (activeKey) minimise(activeKey);
  }, [activeKey, minimise]);
  const closesOutside = useCallback(() => {
    const { current } = boxRef;
    return current?.kind !== "new" || !isWritten(current, `${serverId}:${agentId}`);
  }, [agentId, serverId]);
  if (!box) return null;
  return (
    <ThreadPopover
      key={box.key}
      chat={chat}
      box={box}
      frameRef={frameRef}
      getRoot={getRoot}
      findPlace={findPlace}
      closesOutside={closesOutside}
      onClose={close}
    />
  );
}

function readSelection(
  root: HTMLElement | null,
  stream: Pick<ThreadLayerProps, "items">,
  pages: PagePlaces | null,
): NewThread | null {
  const inPage = pages?.selected();
  if (inPage) {
    const { itemId, title } = inPage.page;
    const { after, before, quote } = inPage.selection;
    return {
      subject: { kind: "page", itemId, title, ...cursorOf(stream, itemId) },
      anchor: { quote, before, after },
    };
  }
  const selected = selectedMessage(root);
  if (!selected) return null;
  const { itemId, range, rows } = selected;
  const anchor = anchorOfRange(rows, range);
  return anchor && { subject: { kind: "message", itemId, ...cursorOf(stream, itemId) }, anchor };
}

/** Where the chat finds the item again once it is no longer loaded. */
function cursorOf(
  { items }: Pick<ThreadLayerProps, "items">,
  itemId: string,
): Pick<DocThreadSubject, "cursor"> {
  const cursor = items.find((item) => getStreamItemMessageId(item) === itemId)?.timelineCursor;
  return cursor ? { cursor: { epoch: cursor.epoch, seq: cursor.seq } } : {};
}

const styles = StyleSheet.create((theme) => ({
  highlight: { backgroundColor: theme.colors.threadHighlight },
  openHighlight: { backgroundColor: theme.colors.threadHighlightOpen },
  active: { borderColor: theme.colors.accentBright },
}));
