import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { PagePlaces } from "./page-places";
import type { QuoteAnchor } from "./quote-range";
import { useAgentThreads, type AgentThreads, type NewThread } from "./use-agent-threads";

/** The thread box that is open in a chat: a thread, or one that has not been started. */
export type OpenThread =
  | {
      kind: "thread";
      threadId: string;
      /** The box is already at its selection: the thread was started there a moment ago. */
      isInPlace?: boolean;
    }
  | { kind: "new"; thread: NewThread };

export interface ChatThreads extends AgentThreads {
  serverId: string;
  agentId: string;
  provider: string | null;
  open: OpenThread | null;
  setOpen(open: OpenThread | null): void;
}

/** A thread as its message draws it. `id` is null for one the user is still writing. */
export interface MessageThread {
  id: string | null;
  anchor: QuoteAnchor;
  isNew: boolean;
  isOpen: boolean;
}

const ChatThreadsContext = createContext<ChatThreads | null>(null);
// Apart from the threads themselves, which change with every word of an answer: each message of
// the chat reads these.
const NO_MESSAGES: ReadonlyMap<string, readonly MessageThread[]> = new Map();
const MessageThreadsContext = createContext(NO_MESSAGES);
const PagePlacesContext = createContext<PagePlaces | null>(null);
const OpenThreadContext = createContext<{ toggleThread(threadId: string): void }>({
  toggleThread: () => {},
});

/** The threads of the chat around this component; null in a view that offers none. */
export function useChatThreads(): ChatThreads | null {
  return useContext(ChatThreadsContext);
}

const NO_THREADS: readonly MessageThread[] = [];

/** The open threads on one message or page of the chat. */
export function useMessageThreads(messageId: string): readonly MessageThread[] {
  return useContext(MessageThreadsContext).get(messageId) ?? NO_THREADS;
}

/** Never changes, so a row of the chat can hold it. */
export function useOpenThreadActions() {
  return useContext(OpenThreadContext);
}

/** Null in a view that offers no threads. */
export function usePagePlaces(): PagePlaces | null {
  return useContext(PagePlacesContext);
}

function messageThreads(
  threads: readonly DocThread[],
  open: OpenThread | null,
): ReadonlyMap<string, readonly MessageThread[]> {
  const byMessage = new Map<string, MessageThread[]>();
  const add = (messageId: string, thread: MessageThread) => {
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), thread]);
  };
  for (const thread of threads) {
    const isOpen = open?.kind === "thread" && open.threadId === thread.id;
    if (!thread.subject || (thread.status === "resolved" && !isOpen)) continue;
    const { quote, before, after } = thread.anchor;
    const anchor = { quote, before, after };
    add(thread.subject.itemId, { id: thread.id, anchor, isNew: thread.unread === true, isOpen });
  }
  if (open?.kind === "new") {
    const { anchor, subject } = open.thread;
    add(subject.itemId, { id: null, anchor, isNew: false, isOpen: true });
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
  const [opened, setOpened] = useState<{ agentId: string; open: OpenThread } | null>(null);
  const value = useMemo((): ChatThreads | null => {
    if (!model || !agentId) return null;
    return {
      ...model,
      serverId,
      agentId,
      provider,
      open: opened?.agentId === agentId ? opened.open : null,
      setOpen: (open) => setOpened(open && { agentId, open }),
    };
  }, [agentId, model, opened, provider, serverId]);
  const open = value?.open ?? null;
  const threads = value?.threads;
  const messages = useMemo(
    () => (threads ? messageThreads(threads, open) : NO_MESSAGES),
    [open, threads],
  );
  const heldMessages = useSameContent(messages, JSON.stringify([...messages]));
  const toggleThread = useCallback(
    (threadId: string) => {
      if (!agentId) return;
      setOpened((current) => {
        const isOpen = current?.open.kind === "thread" && current.open.threadId === threadId;
        return isOpen ? null : { agentId, open: { kind: "thread", threadId } };
      });
    },
    [agentId],
  );
  const actions = useMemo(() => ({ toggleThread }), [toggleThread]);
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

const KEY_QUOTE_CHARS = 120;

/** The same selection finds its unsent question again. */
export function newThreadDraftKey(
  { serverId, agentId }: Pick<ChatThreads, "serverId" | "agentId">,
  { anchor, subject }: NewThread,
): string {
  const { before = "", quote } = anchor;
  const place = `${before.slice(-20)}|${quote.slice(0, KEY_QUOTE_CHARS)}|${quote.length}`;
  return `${serverId}:${agentId}:${subject.itemId}:${place}`;
}
