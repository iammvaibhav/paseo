import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { isAnswering } from "@getpaseo/protocol/doc-threads/state";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { canForkForThread } from "@getpaseo/protocol/doc-threads/forks";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { isWeb } from "@/constants/platform";
import { newThreadDraftKey, type ChatThreads } from "./context";
import { isSummaryBehind, keepsSummary, useThreadDraft, useThreadDrafts } from "./drafts";
import { ForkToggle } from "./fork-toggle";
import { progressOf, WAITING } from "./state";
import { useMarkRead } from "./use-mark-read";
import { ThreadBox, type ThreadBoxMessage } from "./thread-box";
import { isOnWholeChat, type OpenBox } from "./open-threads";
import { ForkPermissions } from "./permission-cards";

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
  const canFork = chat.provider !== null && canForkForThread(chat.provider);
  const offersFork = !isOnChat && canFork && sent === null;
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
      forkRefusal={canFork ? null : t("threads.forkUnsupported")}
      onSend={send}
      onSendAgain={noop}
      onSetClosed={null}
      onMinimise={onMinimise}
    />
  );
}

/** Stands in for the time the host gives a message. */
const SENDING = "sending";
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
  const { markRead, openFile, reply, sendAgain, setClosed } = chat;
  const draftKey = `${chat.serverId}:${thread.id}`;
  const draft = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const [sending, setSending] = useState<string | null>(null);
  const byFork = thread.answeredBy === "fork";
  const closed = thread.status === "resolved";
  const boxRef = useMarkRead(thread, markRead);
  const changeText = useCallback(
    (text: string) => updateDraft(draftKey, { text }),
    [draftKey, updateDraft],
  );
  const send = useCallback(
    async (body: string) => {
      setSending(body);
      const accepted = await reply(thread.id, body);
      setSending(null);
      return accepted;
    },
    [reply, thread.id],
  );
  const handleSendAgain = useCallback(() => void sendAgain(thread), [sendAgain, thread]);
  const handleSetClosed = useCallback(
    (next: boolean) => void setClosed(thread.id, next),
    [setClosed, thread.id],
  );
  const showFile = useCallback(() => {
    openFile(thread);
    closeSheet?.();
  }, [closeSheet, openFile, thread]);
  const messages = useMemo(
    (): ThreadBoxMessage[] =>
      sending === null
        ? thread.messages
        : [...thread.messages, { author: "user", body: sending, ts: SENDING }],
    [sending, thread.messages],
  );
  const offersSummary = byFork && thread.messages.some((message) => message.author === "agent");
  const isSummaryOpen = draft.summary?.isOpen === true;
  const summarize = useMemo(
    () =>
      offersSummary ? (
        <SummarizeButton
          chat={chat}
          threadId={thread.id}
          messageCount={thread.messages.length}
          draftKey={draftKey}
          disabled={isAnswering(thread)}
        />
      ) : undefined,
    [chat, draftKey, offersSummary, thread],
  );
  const summary = useMemo(
    () =>
      isSummaryOpen ? (
        <SummaryEditor
          chat={chat}
          threadId={thread.id}
          messageCount={thread.messages.length}
          draftKey={draftKey}
        />
      ) : undefined,
    [chat, draftKey, isSummaryOpen, thread],
  );
  const { forkAgentId } = thread;
  const permissions = useMemo(
    () => forkAgentId && <ForkPermissions serverId={chat.serverId} agentId={forkAgentId} />,
    [chat.serverId, forkAgentId],
  );
  const canFork = chat.provider !== null && canForkForThread(chat.provider);
  const forkRefusal = canFork ? t("threads.forkOnlyNew") : t("threads.forkUnsupported");
  const isOnChat = isOnWholeChat(thread);
  const quote = thread.subject ? thread.anchor.quote : placeOf(thread, t);
  return (
    <ThreadBox
      ref={boxRef}
      quote={isOnChat ? null : quote}
      title={isOnChat ? placeOf(thread, t) : undefined}
      onPressQuote={thread.subject ? undefined : showFile}
      messages={messages}
      progress={sending === null ? progressOf(thread, t("threads.notAnswered")) : WAITING}
      answeredByFork={byFork}
      closed={closed}
      autoFocus={autoFocus}
      draft={draft.text}
      onDraftChange={changeText}
      composerLeading={summarize}
      forkRefusal={byFork ? null : forkRefusal}
      permissions={permissions}
      footer={summary}
      onSend={send}
      onSendAgain={handleSendAgain}
      onSetClosed={handleSetClosed}
      onMinimise={onMinimise}
    />
  );
}

interface SummaryProps {
  chat: ChatThreads;
  threadId: string;
  messageCount: number;
  draftKey: string;
}

/** Has the fork write a summary into the thread's draft. Null when it could not. */
function useWriteSummary({ chat, threadId, messageCount, draftKey }: SummaryProps) {
  const [isWriting, setIsWriting] = useState(false);
  const updateDraft = useThreadDrafts((state) => state.update);
  const { summarize } = chat;
  const write = useCallback(async () => {
    setIsWriting(true);
    const text = await summarize(threadId);
    setIsWriting(false);
    if (text === null) return;
    updateDraft(draftKey, {
      summary: { text, original: text, messages: messageCount, isOpen: true },
    });
  }, [draftKey, messageCount, summarize, threadId, updateDraft]);
  return { isWriting, write };
}

function SummarizeButton({ disabled, ...props }: SummaryProps & { disabled: boolean }) {
  const { t } = useTranslation();
  const { draftKey, messageCount } = props;
  const { summary } = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const { isWriting, write } = useWriteSummary(props);
  const press = useCallback(() => {
    if (keepsSummary(summary, messageCount)) {
      updateDraft(draftKey, { summary: { ...summary, isOpen: true } });
    } else {
      void write();
    }
  }, [draftKey, messageCount, summary, updateDraft, write]);
  return (
    <Button
      size="sm"
      variant="ghost"
      loading={isWriting}
      disabled={disabled}
      onPress={press}
      style={styles.summarize}
      testID="thread-summarize"
    >
      {isWriting ? t("threads.summarizing") : t("threads.summarize")}
    </Button>
  );
}

/**
 * The fork's summary in a text field: the agent gets exactly what stands there. The text is in
 * the thread's draft, so going back or closing the thread keeps it.
 */
function SummaryEditor(props: SummaryProps) {
  const { t } = useTranslation();
  const { chat, draftKey, messageCount, threadId } = props;
  const { summary } = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const { isWriting, write } = useWriteSummary(props);
  const [isSending, setIsSending] = useState(false);
  const { sendSummary } = chat;
  const change = useCallback(
    (text: string) => {
      const current = useThreadDrafts.getState().drafts[draftKey]?.summary;
      if (current) updateDraft(draftKey, { summary: { ...current, text } });
    },
    [draftKey, updateDraft],
  );
  const goBack = useCallback(() => {
    if (summary) updateDraft(draftKey, { summary: { ...summary, isOpen: false } });
  }, [draftKey, summary, updateDraft]);
  const send = useCallback(async () => {
    if (!summary) return;
    setIsSending(true);
    const isSent = await sendSummary(threadId, summary.text);
    setIsSending(false);
    if (isSent) updateDraft(draftKey, { summary: undefined });
  }, [draftKey, sendSummary, summary, threadId, updateDraft]);
  if (!summary) return null;
  return (
    <View style={styles.summary} testID="thread-summary-check">
      <View style={styles.summaryHeader}>
        <Text style={styles.summaryTitle}>{t("threads.summaryTitle")}</Text>
        {isSummaryBehind(summary, messageCount) ? (
          <Text
            accessibilityRole="button"
            onPress={isWriting ? undefined : write}
            style={styles.summaryRenew}
            testID="thread-summary-renew"
          >
            {isWriting ? t("threads.summarizing") : t("threads.summaryRenew")}
          </Text>
        ) : (
          <Text style={styles.summaryHint}>{t("threads.summaryHint")}</Text>
        )}
      </View>
      <FormTextInput
        initialValue={summary.text}
        // A renewed summary replaces the text in the field.
        resetKey={summary.original}
        onChangeText={change}
        multiline
        autoFocus
        numberOfLines={2}
        inputStyle={SUMMARY_INPUT}
        testID="thread-summary-input"
      />
      <View style={styles.summaryActions}>
        <Button size="sm" variant="ghost" onPress={goBack} testID="thread-summary-back">
          {t("common.actions.back")}
        </Button>
        <Button
          size="sm"
          variant="default"
          loading={isSending}
          disabled={!summary.text.trim()}
          onPress={send}
          testID="thread-summary-send"
        >
          {t("threads.sendSummary")}
        </Button>
      </View>
    </View>
  );
}

/** The field grows with its text, then scrolls. */
const SUMMARY_INPUT = { maxHeight: 220, ...(isWeb ? ({ fieldSizing: "content" } as object) : {}) };

/** What the thread is about, in one line. */
export function placeOf(thread: DocThread, t: TFunction): string {
  if (isOnWholeChat(thread)) return t("threads.wholeChat");
  const quote = thread.anchor.quote.replace(/\s+/g, " ").trim();
  if (thread.subject?.kind === "page") return `${thread.subject.title ?? "Page"}: ${quote}`;
  if (thread.subject) return quote;
  return `${thread.path}:${thread.placement?.startLine ?? thread.anchor.startLine}`;
}

const styles = StyleSheet.create((theme) => ({
  // The label, not the button's padding, stands on the text's edge.
  summarize: { alignSelf: "flex-start", marginLeft: -theme.spacing[3] },
  summary: {
    gap: theme.spacing[2],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    paddingTop: theme.spacing[3],
  },
  summaryHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
    gap: theme.spacing[2],
  },
  summaryTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  summaryHint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  summaryRenew: { color: theme.colors.accentBright, fontSize: theme.fontSize.sm },
  summaryActions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
}));
