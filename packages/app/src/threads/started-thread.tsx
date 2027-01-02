import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { isAnswering } from "@getpaseo/protocol/doc-threads/state";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { isWeb } from "@/constants/platform";
import { isSummaryBehind, keepsSummary, useThreadDraft, useThreadDrafts } from "./drafts";
import { ForkToggle } from "./fork-toggle";
import { ForkPermissions } from "./permission-cards";
import { progressOf, WAITING } from "./state";
import type { ThreadActions } from "./thread-actions";
import { ThreadBox, type ThreadBoxMessage, type ThreadBoxProps } from "./thread-box";
import { useForkRefusal } from "./use-fork-refusal";
import { useMarkRead } from "./use-mark-read";

/** Stands in for the time the host gives a message. */
export const SENDING = "sending";

/** A thread the host has, in the chat or in a file: what one can do does not depend on the place. */
export function StartedThread({
  serverId,
  thread,
  actions,
  draftKey,
  ...place
}: {
  serverId: string;
  thread: DocThread;
  actions: ThreadActions;
  draftKey: string;
} & Pick<ThreadBoxProps, "quote" | "onPressQuote" | "title" | "autoFocus" | "onMinimise">) {
  const { t } = useTranslation();
  const { markRead, reply, sendAgain, setClosed } = actions;
  const draft = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const byFork = thread.answeredBy === "fork";
  const boxRef = useMarkRead(thread, markRead);
  const forkRefusal = useForkRefusal(serverId, thread.agentId, "threadsToForks");
  const offersFork = !byFork && forkRefusal === null;
  const asksFork = offersFork && draft.byFork === true;
  const changeText = useCallback(
    (text: string) => updateDraft(draftKey, { text }),
    [draftKey, updateDraft],
  );
  const setAsksFork = useCallback(
    (next: boolean) => updateDraft(draftKey, { byFork: next }),
    [draftKey, updateDraft],
  );
  const { messages, isSending, send } = useSending(
    thread,
    useCallback(
      async (body: string, toFork: boolean) => {
        if (toFork) setAsksFork(true);
        const isAccepted = await reply(thread, body, { toFork });
        if (isAccepted) updateDraft(draftKey, { byFork: undefined });
        return isAccepted;
      },
      [draftKey, reply, setAsksFork, thread, updateDraft],
    ),
  );
  const handleSend = useCallback(
    (body: string, { toFork }: { toFork: boolean }) => send(body, !byFork && (toFork || asksFork)),
    [asksFork, byFork, send],
  );
  const handleSendAgain = useCallback(() => void sendAgain(thread), [sendAgain, thread]);
  const handleSetClosed = useCallback(
    (next: boolean) => void setClosed(thread.id, next),
    [setClosed, thread.id],
  );
  const hasAnswer = thread.messages.some((message) => message.author === "agent");
  const summaryProps = useMemo(
    () => ({ actions, threadId: thread.id, messageCount: thread.messages.length, draftKey }),
    [actions, draftKey, thread.id, thread.messages.length],
  );
  const isAnswered = !isAnswering(thread);
  const leading = useMemo(() => {
    if (byFork) {
      return hasAnswer ? <SummarizeButton {...summaryProps} disabled={!isAnswered} /> : undefined;
    }
    return offersFork ? <ForkToggle value={asksFork} onChange={setAsksFork} /> : undefined;
  }, [asksFork, byFork, hasAnswer, isAnswered, offersFork, setAsksFork, summaryProps]);
  const isSummaryOpen = draft.summary?.isOpen === true;
  const summary = useMemo(
    () => (isSummaryOpen ? <SummaryEditor {...summaryProps} /> : undefined),
    [isSummaryOpen, summaryProps],
  );
  const { forkAgentId } = thread;
  const location = useMemo(
    () => ({ serverId, agentId: thread.agentId, threadId: thread.id }),
    [serverId, thread.agentId, thread.id],
  );
  const permissions = useMemo(
    () => forkAgentId && <ForkPermissions serverId={serverId} agentId={forkAgentId} />,
    [forkAgentId, serverId],
  );
  return (
    <ThreadBox
      {...place}
      ref={boxRef}
      location={location}
      messages={messages}
      progress={isSending ? WAITING : progressOf(thread, t("threads.notAnswered"))}
      answeredByFork={byFork}
      closed={thread.status === "resolved"}
      draft={draft.text}
      onDraftChange={changeText}
      composerLeading={leading}
      forkRefusal={byFork ? null : forkRefusal}
      permissions={permissions}
      footer={summary}
      onSend={handleSend}
      onSendAgain={handleSendAgain}
      onSetClosed={handleSetClosed}
    />
  );
}

/** Shows a message at once. The host's own copy replaces it, which for a fork is long before it runs. */
function useSending(
  thread: DocThread,
  deliver: (body: string, toFork: boolean) => Promise<boolean>,
) {
  const [sending, setSending] = useState<{ message: ThreadBoxMessage; after: number } | null>(null);
  const count = thread.messages.length;
  const send = useCallback(
    async (body: string, toFork: boolean) => {
      const message = { author: "user" as const, body, ts: SENDING };
      setSending({ message: toFork ? { ...message, kind: "fork" } : message, after: count });
      const isAccepted = await deliver(body, toFork);
      setSending(null);
      return isAccepted;
    },
    [count, deliver],
  );
  const isSending =
    sending !== null &&
    !thread.messages
      .slice(sending.after)
      .some(({ author, body }) => author === "user" && body === sending.message.body);
  const messages = useMemo(
    (): readonly ThreadBoxMessage[] =>
      isSending && sending ? [...thread.messages, sending.message] : thread.messages,
    [isSending, sending, thread.messages],
  );
  return { messages, isSending, send };
}

interface SummaryProps {
  actions: Pick<ThreadActions, "summarize" | "sendSummary">;
  threadId: string;
  messageCount: number;
  draftKey: string;
}

/** Has the fork write a summary into the thread's draft. Null when it could not. */
function useWriteSummary({ actions, threadId, messageCount, draftKey }: SummaryProps) {
  const [isWriting, setIsWriting] = useState(false);
  const updateDraft = useThreadDrafts((state) => state.update);
  const { summarize } = actions;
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
  const { actions, draftKey, messageCount, threadId } = props;
  const { summary } = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const { isWriting, write } = useWriteSummary(props);
  const [isSending, setIsSending] = useState(false);
  const { sendSummary } = actions;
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
