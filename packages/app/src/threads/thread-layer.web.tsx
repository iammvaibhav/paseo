import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet } from "react-native-unistyles";
import type { DocThreadSubject } from "@getpaseo/protocol/doc-threads/types";
import { useActionHandler } from "@/actions";
import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";
import { useIsCompactFormFactor } from "@/constants/layout";
import { usePaneFocus } from "@/panels/pane-context";
import { getStreamItemMessageId } from "@/types/stream";
import { newThreadDraftKey, useChatThreads, usePagePlaces, type ChatThreads } from "./context";
import { useThreadDrafts } from "./drafts";
import { selectedMessage } from "./message-selection.web";
import { NEW_THREAD_PLACE, type PagePlaces } from "./page-places";
import { anchorOfRange, quoteRange } from "./quote-range";
import { START_THREAD_EVENT } from "./start-event";
import type { ThreadLayerProps } from "./thread-layer-props";
import { OPEN_THREAD_HIGHLIGHT, THREAD_HIGHLIGHT } from "./thread-highlight.web";
import { StartButton } from "./start-button.web";
import { ThreadPopover, type ThreadPlace } from "./thread-popover.web";
import { revealQuote } from "./thread-reveal.web";
import { ThreadSheet } from "./thread-sheet";
import type { NewThread } from "./use-agent-threads";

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
  const isCompact = useIsCompactFormFactor();
  const { isInteractive } = usePaneFocus();
  const { open, setOpen } = chat;
  const pages = usePagePlaces();
  const streamRef = useRef(stream);
  streamRef.current = stream;

  const startFromSelection = useCallback((): boolean => {
    const thread = readSelection(rootRef.current, streamRef.current, pages);
    if (!thread) return false;
    setOpen({ kind: "new", thread });
    return true;
  }, [pages, setOpen]);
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
  const { findPlace, isPlaced } = useOpenPlace(chat, pages, getRoot, getStream);
  const close = useCallback(() => setOpen(null), [setOpen]);
  const newThread = open?.kind === "new" ? open.thread : null;
  const draftKey = newThread && newThreadDraftKey(chat, newThread);
  const closesOutside = useCallback(
    (isOverText: boolean) =>
      draftKey ? !useThreadDrafts.getState().drafts[draftKey]?.text : isOverText,
    [draftKey],
  );

  return (
    <div ref={rootRef} data-thread-root="" style={DISPLAY_CONTENTS}>
      <style>{`::highlight(${THREAD_HIGHLIGHT}) { background-color: ${styles.highlight.backgroundColor}; } ::highlight(${OPEN_THREAD_HIGHLIGHT}) { background-color: ${styles.openHighlight.backgroundColor}; }`}</style>
      {children}
      {isCompact ? <ThreadSheet /> : null}
      {!isCompact && isPlaced ? (
        <ThreadPopover
          key={chat.agentId}
          chat={chat}
          getRoot={getRoot}
          findPlace={findPlace}
          closesOutside={closesOutside}
          onClose={close}
        />
      ) : null}
      {open ? null : <StartButton getRoot={getRoot} onStart={startFromSelection} />}
    </div>
  );
}

/** Where the open box goes, once the chat shows the place of a thread opened from elsewhere. */
function useOpenPlace(
  { agentId, open, serverId, threads }: ChatThreads,
  pages: PagePlaces | null,
  getRoot: () => HTMLElement | null,
  getStream: () => Omit<ThreadLayerProps, "children">,
) {
  const thread =
    open?.kind === "thread" ? threads.find((item) => item.id === open.threadId) : undefined;
  const subject = open?.kind === "new" ? open.thread.subject : thread?.subject;
  const anchor = open?.kind === "new" ? open.thread.anchor : thread?.anchor;
  const openId = open?.kind === "thread" ? open.threadId : null;

  // A thread opened from the list or its row may be anywhere in the chat, loaded or not.
  const [revealed, setRevealed] = useState<string | null>(null);
  const hasThread = thread !== undefined;
  const isInPlace = open?.kind === "new" || open?.isInPlace === true;
  useEffect(() => {
    if (!openId || !hasThread || isInPlace) return;
    if (!subject || !anchor) {
      setRevealed(openId);
      return;
    }
    const abort = new AbortController();
    void revealQuote({
      root: getRoot(),
      subject,
      anchor,
      serverId,
      agentId,
      getStream,
      findInPage: () => pages?.find(subject.itemId, openId) ?? null,
      signal: abort.signal,
    }).finally(() => {
      if (!abort.signal.aborted) setRevealed(openId);
    });
    return () => abort.abort();
    // A thread is revealed when it opens, not when a message changes it.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, hasThread, openId, serverId]);

  const findPlace = useCallback((): ThreadPlace | null => {
    if (!subject || !anchor) return null;
    const inPage = pages?.find(subject.itemId, openId ?? NEW_THREAD_PLACE);
    if (inPage) return { rect: inPage, isExact: true };
    const rows = findMessageRows(getRoot(), subject.itemId);
    const range = subject.kind === "message" ? quoteRange(rows, anchor) : null;
    if (range) return { rect: range.getBoundingClientRect(), isExact: true };
    return rows[0] ? { rect: rows[0].getBoundingClientRect(), isExact: false } : null;
  }, [anchor, getRoot, openId, pages, subject]);
  const isRevealed = openId !== null && revealed === openId;
  return { findPlace, isPlaced: isInPlace || (hasThread && isRevealed) };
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
}));
