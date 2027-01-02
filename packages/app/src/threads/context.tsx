import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { canForkForThread } from "@getpaseo/protocol/doc-threads/forks";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useEnclosingPane } from "@/panels/pane-context";
import { useHostFeature } from "@/runtime/host-features";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { createWorkspaceFileTabTarget } from "@/workspace/file-open";
import { useThreadDrafts } from "./drafts";
import {
  isBoxOf,
  isOnWholeChat,
  newChatThread,
  readBoxes,
  useBoxesLoaded,
  useChatBoxes,
  useOpenBoxes,
  type NewThread,
  type OpenBox,
} from "./open-threads";
import { PagePlaces } from "./page-places";
import type { QuoteAnchor } from "./quote-range";
import { threadToOpen } from "./thread-turns";
import { useAgentThreads, type AgentThreads } from "./use-agent-threads";

/** The box the user acted on last. The number changes with every such act. */
export interface BoxFocus {
  key: string;
  revision: number;
  /** Opened from elsewhere, so its text may have to be brought on screen first. */
  reveals: boolean;
  /** The question was just sent: the started thread takes the cursor only if its box had it. */
  isTakeover?: boolean;
  /** Opened by a touch: the cursor would bring up the keyboard. */
  leavesCursor?: boolean;
}

export interface ChatThreads extends AgentThreads {
  serverId: string;
  agentId: string;
  /** The open boxes. A phone and a narrow window show the active one only. */
  boxes: readonly OpenBox[];
  activeKey: string | null;
  focus: BoxFocus | null;
  /** Opens a thread, or goes to the box it has. */
  openThread(threadId: string): void;
  /** Makes an open box the active one. The cursor stays where it is. */
  activate(key: string): void;
  /** Puts a box away. Its text keeps the mark, and what was typed is still there next time. */
  minimise(key: string): void;
  /** Shows the file of a thread at its lines, in VS Code where the host has it. */
  openFile(thread: DocThread): void;
  /** Null when the host refused the message. */
  setSent(key: string, message: string | null): void;
  /** The host started the new thread of a box, which stays where it is. */
  showStarted(key: string, threadId: string): void;
}

/** A thread as its message draws it. */
export interface MessageThread {
  /** The thread, or the box of one the user is still writing. */
  id: string;
  anchor: QuoteAnchor;
  isNew: boolean;
  /** Its box is open, which tints the text a little more. */
  isOpen: boolean;
  hasMark: boolean;
}

const ChatThreadsContext = createContext<ChatThreads | null>(null);
// Apart from the threads themselves, which change with every word of an answer: each message of
// the chat reads these.
const NO_MESSAGES: ReadonlyMap<string, readonly MessageThread[]> = new Map();
const MessageThreadsContext = createContext(NO_MESSAGES);
const PagePlacesContext = createContext<PagePlaces | null>(null);
const OpenThreadContext = createContext<{
  /** Opens the thread at its mark, or puts it away when it is the active one. */
  toggleThread(id: string): void;
  /** Opens the box of a thread the user has yet to write. Null in a view that offers none. */
  startThread: ((thread: NewThread) => void) | null;
  /**
   * After a click on text with these threads: makes the most recent one the active one, then the
   * next. The only one stays as it is when it is active.
   */
  openThreadsAt(ids: readonly string[], options: { byTouch: boolean }): void;
  /**
   * Starts a forked thread on the chat as a whole, with its box beside the chat and the cursor
   * where it is. False when the host refused, after saying why. Null when this chat has no forks.
   */
  startFork: ((message: ForkedMessage) => Promise<boolean>) | null;
  /** Shortcuts reuse the latest open thread on this selection. Only a quick prompt sends. */
  startOrContinue: ((thread: NewThread, body?: string) => void) | null;
}>({
  toggleThread: () => {},
  openThreadsAt: () => {},
  startThread: null,
  startFork: null,
  startOrContinue: null,
});

export interface ForkedMessage {
  body: string;
  attachments: AgentAttachment[];
}

/** The threads of the chat around this component; null in a view that offers none. */
export function useChatThreads(): ChatThreads | null {
  return useContext(ChatThreadsContext);
}

const NO_THREADS: readonly MessageThread[] = [];

/** The threads to draw on one message or page of the chat. */
export function useMessageThreads(messageId: string): readonly MessageThread[] {
  return useContext(MessageThreadsContext).get(messageId) ?? NO_THREADS;
}

/** Does not change with the threads, so a row of the chat can hold it. */
export function useOpenThreadActions() {
  return useContext(OpenThreadContext);
}

/** Null in a view that offers no threads. */
export function usePagePlaces(): PagePlaces | null {
  return useContext(PagePlacesContext);
}

function messageThreads(
  threads: readonly DocThread[],
  boxes: readonly OpenBox[],
): ReadonlyMap<string, readonly MessageThread[]> {
  const byMessage = new Map<string, MessageThread[]>();
  const add = (messageId: string, thread: MessageThread) => {
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), thread]);
  };
  for (const thread of threads) {
    const box = boxes.find((candidate) => isBoxOf(candidate, thread.id));
    if (!thread.subject || (thread.status === "resolved" && !box)) continue;
    const { quote, before, after } = thread.anchor;
    add(thread.subject.itemId, {
      id: thread.id,
      anchor: { quote, before, after },
      isNew: thread.unread === true,
      isOpen: box !== undefined,
      hasMark: true,
    });
  }
  for (const box of boxes) {
    if (box.kind !== "new") continue;
    add(box.thread.subject.itemId, {
      id: box.key,
      anchor: box.thread.anchor,
      isNew: false,
      isOpen: box.isMinimised !== true,
      hasMark: box.isMinimised === true,
    });
  }
  return byMessage;
}

/** The previous value for as long as the next one says the same. */
function useSameContent<T>(value: T, key: string): T {
  const held = useRef({ value, key });
  if (held.current.key !== key) held.current = { value, key };
  return held.current.value;
}

export function ChatThreadsProvider({
  serverId,
  agentId,
  provider,
  children,
}: {
  serverId: string;
  /** Null while the chat is a draft. */
  agentId: string | null;
  provider: string | null;
  children: ReactNode;
}) {
  const model = useAgentThreads(serverId, agentId);
  const pane = useEnclosingPane();
  const chatKey = `${serverId}:${agentId ?? ""}`;
  const allBoxes = useChatBoxes(chatKey);
  const change = useOpenBoxes((state) => state.change);
  const [acted, setActed] = useState<{
    chatKey: string;
    activeKey: string | null;
    focus: BoxFocus | null;
  } | null>(null);
  const current = acted?.chatKey === chatKey ? acted : null;
  usePruneBoxes(model, chatKey);

  const act = useCallback(
    (key: string, { reveals = false, leavesCursor }: Partial<Omit<BoxFocus, "key">> = {}) =>
      setActed((last) => ({
        chatKey,
        activeKey: key,
        focus: { key, reveals, leavesCursor, revision: (last?.focus?.revision ?? 0) + 1 },
      })),
    [chatKey],
  );
  const activate = useCallback(
    (key: string) => {
      // A press on the button that puts a box away also reaches the box.
      if (!readBoxes(chatKey).some((box) => box.key === key)) return;
      setActed((last) => ({ chatKey, focus: last?.focus ?? null, activeKey: key }));
    },
    [chatKey],
  );
  const show = useCallback(
    (threadId: string, options?: Partial<Omit<BoxFocus, "key">>) => {
      const box = readBoxes(chatKey).find((candidate) => isBoxOf(candidate, threadId));
      if (!box) change(chatKey, (boxes) => [...boxes, { key: threadId, kind: "thread", threadId }]);
      act(box?.key ?? threadId, options);
    },
    [act, change, chatKey],
  );
  const openThread = useCallback((threadId: string) => show(threadId, { reveals: true }), [show]);
  const startThread = useCallback(
    (thread: NewThread, options?: Partial<Omit<BoxFocus, "key">>) => {
      const draftKey = newThreadDraftKey(chatKey, thread);
      const boxes = readBoxes(chatKey);
      const unsent = boxes.find(
        (box) => box.kind === "new" && newThreadDraftKey(chatKey, box.thread) === draftKey,
      );
      // An earlier thread on the same text may still have the plain key.
      const key = unsent?.key ?? unusedKey(boxes, draftKey);
      change(chatKey, (previous) => [
        ...previous.filter((box) => box.key !== key),
        { key, kind: "new", thread },
      ]);
      act(key, options);
    },
    [act, change, chatKey],
  );
  const minimise = useCallback(
    (key: string) => {
      change(chatKey, (boxes) =>
        boxes.flatMap((box) => {
          if (box.key !== key) return [box];
          if (box.kind === "thread") return [];
          return isWritten(box, chatKey) ? [{ ...box, isMinimised: true }] : [];
        }),
      );
      setActed((last) =>
        last?.activeKey === key ? { chatKey, activeKey: null, focus: last.focus } : last,
      );
    },
    [change, chatKey],
  );
  const setSent = useCallback(
    (key: string, message: string | null) =>
      change(chatKey, (boxes) =>
        boxes.map((box) =>
          box.key === key && box.kind === "new" ? { ...box, sent: message ?? undefined } : box,
        ),
      ),
    [change, chatKey],
  );
  const showStarted = useCallback(
    (key: string, threadId: string) => {
      change(chatKey, (boxes) =>
        boxes.flatMap((box): OpenBox[] => {
          if (box.key !== key) return [box];
          // Put away while it was sent.
          const isMinimised = box.kind === "new" && box.isMinimised === true;
          return isMinimised ? [] : [{ key, kind: "thread", threadId }];
        }),
      );
      // The field of the started thread takes over the cursor.
      setActed((last) =>
        last?.activeKey === key
          ? {
              chatKey,
              activeKey: key,
              focus: {
                key,
                reveals: false,
                isTakeover: true,
                leavesCursor: last.focus?.leavesCursor,
                revision: (last.focus?.revision ?? 0) + 1,
              },
            }
          : last,
      );
    },
    [change, chatKey],
  );
  const isCompact = useIsCompactFormFactor();
  const sendNew = useStableEvent(
    async (thread: NewThread, body: string, attachments?: AgentAttachment[]) => {
      if (!model) return false;
      const fromComposer = isOnWholeChat(thread);
      const input = {
        ...thread,
        body,
        attachments,
        answeredBy: fromComposer ? ("fork" as const) : ("agent" as const),
      };
      // A fork from the main composer must not cover it or take its cursor.
      if (fromComposer && isCompact) return (await model.start(input)) !== null;
      const key = unusedKey(readBoxes(chatKey), newThreadDraftKey(chatKey, thread));
      change(chatKey, (boxes) => [...boxes, { key, kind: "new", thread, sent: body }]);
      act(key, { leavesCursor: fromComposer });
      const threadId = await model.start(input);
      if (threadId) showStarted(key, threadId);
      else change(chatKey, (boxes) => boxes.filter((box) => box.key !== key));
      return threadId !== null;
    },
  );
  const startFork = useStableEvent(({ body, attachments }: ForkedMessage) =>
    sendNew(newChatThread(body), body, attachments),
  );
  const openFile = useStableEvent((thread: DocThread) => {
    const { endLine, startLine } = thread.placement ?? thread.anchor;
    const path = thread.filePath ?? thread.path;
    const location = { path, lineStart: startLine, lineEnd: endLine };
    const workspaceId = agentWorkspaceId(serverId, thread.agentId) ?? pane?.workspace.workspaceId;
    // The agent grid has no pane, and a plugin's pane can show an agent of another workspace.
    const isAgentsPane =
      pane?.workspace.serverId === serverId && pane.workspace.workspaceId === workspaceId;
    if (isAgentsPane && pane.commands.openFileInBrowserEditor) {
      pane.commands.openFileInBrowserEditor(location, thread.id);
    } else if (isAgentsPane) {
      pane.commands.openFileInWorkspace({ location, disposition: "preferred" });
    } else if (workspaceId) {
      const target = createWorkspaceFileTabTarget(location);
      navigateToWorkspace({ serverId, workspaceId, target });
    }
  });
  const toggleThread = useStableEvent((id: string) => {
    const box = readBoxes(chatKey).find((candidate) => isBoxOf(candidate, id));
    if (box?.kind === "new" && box.isMinimised) startThread(box.thread);
    else if (box && box.key === current?.activeKey) minimise(box.key);
    else show(id);
  });
  const openThreadsAt = useStableEvent(
    (ids: readonly string[], { byTouch }: { byTouch: boolean }) => {
      const open = readBoxes(chatKey);
      const active = open.find((box) => box.key === current?.activeKey);
      // The host lists the threads by their last message; one the user has yet to send is newer.
      const all = [
        ...(model?.threads.map((thread) => thread.id) ?? []),
        ...open.flatMap((box) => (box.kind === "new" ? [box.key] : [])),
      ];
      const found = all.filter((id) => ids.includes(id));
      const next = threadToOpen(found, (id) => active !== undefined && isBoxOf(active, id));
      if (!next) return;
      const box = open.find((candidate) => isBoxOf(candidate, next));
      const options = { leavesCursor: byTouch };
      if (box?.kind === "new") startThread(box.thread, options);
      else show(next, options);
    },
  );
  const startOrContinue = useStableEvent((wanted: NewThread, body?: string) => {
    if (!model) return;
    const key = newThreadDraftKey(chatKey, wanted);
    const existing = model.threads.findLast(
      ({ anchor, status, subject }) =>
        status === "open" &&
        subject &&
        anchor.quote === wanted.anchor.quote &&
        newThreadDraftKey(chatKey, { anchor, subject }) === key,
    );
    if (existing) {
      show(existing.id);
      if (body) void model.reply(existing, body, { toFork: false });
    } else if (body) {
      void sendNew(wanted, body);
    } else startThread(wanted);
  });
  const setModelClosed = model?.setClosed;
  const setClosed = useCallback(
    (threadId: string, closed: boolean) => {
      const box = readBoxes(chatKey).find((candidate) => isBoxOf(candidate, threadId));
      if (closed && box) minimise(box.key);
      return setModelClosed?.(threadId, closed) ?? Promise.resolve(false);
    },
    [chatKey, minimise, setModelClosed],
  );
  const closeIfFinished = useStableEvent(async (threadId: string) => {
    const isClosed = (await model?.closeIfFinished(threadId)) ?? false;
    const box = readBoxes(chatKey).find((candidate) => isBoxOf(candidate, threadId));
    if (isClosed && box) minimise(box.key);
    return isClosed;
  });

  const activeKey = current?.activeKey ?? null;
  const focus = current?.focus ?? null;
  const threads = model?.threads;
  const boxes = useMemo(
    () =>
      allBoxes.filter((box) =>
        box.kind === "new"
          ? box.isMinimised !== true
          : threads?.some((thread) => thread.id === box.threadId),
      ),
    [allBoxes, threads],
  );
  const heldBoxes = useSameContent(boxes, JSON.stringify(boxes));
  const value = useMemo((): ChatThreads | null => {
    if (!model || !agentId) return null;
    return {
      ...model,
      setClosed,
      closeIfFinished,
      serverId,
      agentId,
      boxes: heldBoxes,
      activeKey,
      focus,
      openThread,
      activate,
      minimise,
      openFile,
      setSent,
      showStarted,
    };
  }, [
    activate,
    activeKey,
    agentId,
    closeIfFinished,
    focus,
    heldBoxes,
    minimise,
    model,
    openFile,
    openThread,
    serverId,
    setClosed,
    setSent,
    showStarted,
  ]);
  const messages = useMemo(
    () => (threads ? messageThreads(threads, allBoxes) : NO_MESSAGES),
    [allBoxes, threads],
  );
  const heldMessages = useSameContent(messages, JSON.stringify([...messages]));
  const offersThreads = value !== null;
  const offersForks =
    useHostFeature(serverId, "threadsFromComposer") &&
    offersThreads &&
    provider !== null &&
    canForkForThread(provider);
  const actions = useMemo(
    () => ({
      toggleThread,
      openThreadsAt,
      startThread: offersThreads ? startThread : null,
      startFork: offersForks ? startFork : null,
      startOrContinue: offersThreads ? startOrContinue : null,
    }),
    [
      startOrContinue,
      offersForks,
      offersThreads,
      openThreadsAt,
      startFork,
      startThread,
      toggleThread,
    ],
  );
  const [pages] = useState(() => new PagePlaces());
  return (
    <OpenThreadContext.Provider value={actions}>
      <MessageThreadsContext.Provider value={heldMessages}>
        <PagePlacesContext.Provider value={value ? pages : null}>
          <ChatThreadsContext.Provider value={value}>{children}</ChatThreadsContext.Provider>
        </PagePlacesContext.Provider>
      </MessageThreadsContext.Provider>
    </OpenThreadContext.Provider>
  );
}

function agentWorkspaceId(serverId: string, agentId: string): string | undefined {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  return agent?.workspaceId;
}

/** Drops the boxes of threads that are done or gone once the chat's threads are known. */
function usePruneBoxes(model: AgentThreads | null, chatKey: string) {
  const change = useOpenBoxes((state) => state.change);
  const prunedRef = useRef<string | null>(null);
  const areBoxesLoaded = useBoxesLoaded();
  const threads = model?.isLoaded && areBoxesLoaded ? model.threads : null;
  useEffect(() => {
    if (!threads || prunedRef.current === chatKey) return;
    prunedRef.current = chatKey;
    // One on a file or on the whole chat has no place in it to come back to.
    const lasting = new Set(
      threads.flatMap((thread) =>
        thread.status === "open" && thread.subject && !isOnWholeChat(thread) ? [thread.id] : [],
      ),
    );
    const arrived = new Set(threads.map(({ messages }) => messages[0]?.body));
    const restore = (box: OpenBox): OpenBox[] => {
      if (box.kind === "thread") return lasting.has(box.threadId) ? [box] : [];
      const { sent, ...unsent } = box;
      if (sent === undefined) return isWritten(box, chatKey) ? [box] : [];
      // The app closed while this was on its way to the host.
      if (arrived.has(sent)) return [];
      const draftKey = newThreadDraftKey(chatKey, box.thread);
      useThreadDrafts.getState().update(draftKey, { text: sent });
      return [unsent];
    };
    change(chatKey, (boxes) => boxes.flatMap(restore));
  }, [change, chatKey, threads]);
}

function unusedKey(boxes: readonly OpenBox[], wanted: string): string {
  let key = wanted;
  while (boxes.some((box) => box.key === key)) key += "+";
  return key;
}

/** Whether opening the box puts the cursor into its field. */
export function takesCursor({ focus }: ChatThreads, box: OpenBox): boolean {
  return focus?.key !== box.key || !focus.leavesCursor;
}

/** Whether a new thread holds something of the user's. */
export function isWritten(box: Extract<OpenBox, { kind: "new" }>, chat: string): boolean {
  const { drafts } = useThreadDrafts.getState();
  const text = box.sent ?? drafts[newThreadDraftKey(chat, box.thread)]?.text;
  return Boolean(text?.trim());
}

const KEY_QUOTE_CHARS = 120;

/** The same selection finds its unsent question again. `chat` names the host and the agent. */
export function newThreadDraftKey(chat: string, { anchor, subject }: NewThread): string {
  const { before = "", quote } = anchor;
  const place = `${before.slice(-20)}|${quote.slice(0, KEY_QUOTE_CHARS)}|${quote.length}`;
  return `${chat}:${subject.itemId}:${place}`;
}
