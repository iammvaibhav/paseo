import { useCallback, useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { newThreadDraftKey, type ChatThreads } from "./context";
import { useThreadDraft, useThreadDrafts } from "./drafts";
import { ForkToggle } from "./fork-toggle";
import { SENDING, StartedThread } from "./started-thread";
import { WAITING } from "./state";
import { ThreadBox, type ThreadBoxMessage } from "./thread-box";
import { isOnWholeChat, type OpenBox } from "./open-threads";
import { useForkRefusal } from "./use-fork-refusal";

interface ChatThreadBoxProps {
  chat: ChatThreads;
  box: OpenBox;
  autoFocus: boolean;
  /** Closes the sheet around the box, which has its own button for it and would cover a file. */
  closeSheet?(): void;
}

/** An open thread of a chat, inside whatever frame the platform gives it. */
export function ChatThreadBox({ chat, box, autoFocus, closeSheet }: ChatThreadBoxProps) {
  const { minimise } = chat;
  const { key } = box;
  const minimiseBox = useCallback(() => minimise(key), [key, minimise]);
  const putAway = closeSheet ? undefined : minimiseBox;
  if (box.kind === "new") {
    return <NewThreadBox chat={chat} box={box} autoFocus={autoFocus} onMinimise={putAway} />;
  }
  const thread = chat.threads.find((candidate) => candidate.id === box.threadId);
  if (!thread) return null;
  return (
    <StartedThreadBox
      chat={chat}
      thread={thread}
      autoFocus={autoFocus}
      onMinimise={putAway}
      closeSheet={closeSheet}
    />
  );
}

function NewThreadBox({
  chat,
  box,
  autoFocus,
  onMinimise,
}: {
  chat: ChatThreads;
  box: Extract<OpenBox, { kind: "new" }>;
  autoFocus: boolean;
  onMinimise?(): void;
}) {
  const { key, thread } = box;
  const draftKey = newThreadDraftKey(`${chat.serverId}:${chat.agentId}`, thread);
  const draft = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const { t } = useTranslation();
  const isOnChat = isOnWholeChat(thread);
  const byFork = isOnChat || (draft.byFork ?? false);
  // Shown at once; the host's own copy replaces it a moment later.
  const sent = box.sent ?? null;
  const { setSent, showStarted, start } = chat;
  const changeText = useCallback(
    (text: string) => updateDraft(draftKey, { text }),
    [draftKey, updateDraft],
  );
  const setByFork = useCallback(
    (next: boolean) => updateDraft(draftKey, { byFork: next }),
    [draftKey, updateDraft],
  );
  const send = useCallback(
    async (body: string, { toFork }: { toFork: boolean }) => {
      if (toFork) setByFork(true);
      setSent(key, body);
      const answeredBy = byFork || toFork ? "fork" : "agent";
      const threadId = await start({ ...thread, body, answeredBy });
      if (threadId === null) {
        setSent(key, null);
        return false;
      }
      updateDraft(draftKey, { text: undefined, byFork: undefined });
      showStarted(key, threadId);
      return true;
    },
    [byFork, draftKey, key, setByFork, setSent, showStarted, start, thread, updateDraft],
  );
  const messages = useMemo(
    (): ThreadBoxMessage[] => (sent === null ? [] : [{ author: "user", body: sent, ts: SENDING }]),
    [sent],
  );
  const forkRefusal = useForkRefusal(chat.serverId, chat.agentId, "chatThreads");
  const offersFork = !isOnChat && forkRefusal === null && sent === null;
  const forkToggle = useMemo(
    () => (offersFork ? <ForkToggle value={byFork} onChange={setByFork} /> : undefined),
    [byFork, offersFork, setByFork],
  );
  return (
    <ThreadBox
      quote={isOnChat ? null : thread.anchor.quote}
      title={isOnChat ? t("threads.wholeChat") : undefined}
      messages={messages}
      progress={sent === null ? null : WAITING}
      answeredByFork={byFork}
      closed={false}
      autoFocus={autoFocus}
      draft={draft.text}
      onDraftChange={changeText}
      composerLeading={forkToggle}
      forkRefusal={forkRefusal}
      onSend={send}
      onSendAgain={noop}
      onSetClosed={null}
      onMinimise={onMinimise}
    />
  );
}

const noop = () => {};

function StartedThreadBox({
  chat,
  thread,
  autoFocus,
  onMinimise,
  closeSheet,
}: {
  chat: ChatThreads;
  thread: DocThread;
  autoFocus: boolean;
  onMinimise?(): void;
  closeSheet?(): void;
}) {
  const { t } = useTranslation();
  const { openFile } = chat;
  const showFile = useCallback(() => {
    openFile(thread);
    closeSheet?.();
  }, [closeSheet, openFile, thread]);
  const isOnChat = isOnWholeChat(thread);
  const quote = thread.subject ? thread.anchor.quote : placeOf(thread, t);
  return (
    <StartedThread
      serverId={chat.serverId}
      thread={thread}
      actions={chat}
      draftKey={`${chat.serverId}:${thread.id}`}
      quote={isOnChat ? null : quote}
      title={isOnChat ? placeOf(thread, t) : undefined}
      onPressQuote={thread.subject ? undefined : showFile}
      autoFocus={autoFocus}
      onMinimise={onMinimise}
    />
  );
}

/** What the thread is about, in one line. */
export function placeOf(thread: DocThread, t: TFunction): string {
  if (isOnWholeChat(thread)) return t("threads.wholeChat");
  const quote = thread.anchor.quote.replace(/\s+/g, " ").trim();
  if (thread.subject?.kind === "page") return `${thread.subject.title ?? "Page"}: ${quote}`;
  if (thread.subject) return quote;
  return `${thread.path}:${thread.placement?.startLine ?? thread.anchor.startLine}`;
}
