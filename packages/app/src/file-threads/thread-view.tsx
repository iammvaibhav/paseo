import { useCallback, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { useThreadDraft, useThreadDrafts } from "@/threads/drafts";
import { progressOf } from "@/threads/state";
import { ThreadBox } from "@/threads/thread-box";
import { useMarkRead } from "@/threads/use-mark-read";

/** What a thread box can do. Each resolves false when the host refused, after saying why. */
export interface ThreadActions {
  reply(threadId: string, body: string): Promise<boolean>;
  resolve(threadId: string, resolved: boolean): Promise<boolean>;
  sendAgain(thread: DocThread): Promise<boolean>;
  markRead(threadId: string): void;
}

/** A thread on lines of a file. It stands at them, so it quotes them only once they changed. */
export function ThreadView({
  thread,
  actions,
  onMinimise,
}: {
  thread: DocThread;
  actions: ThreadActions;
  /** Where the thread can be put away at its lines. */
  onMinimise?(threadId: string): void;
}) {
  const { t } = useTranslation();
  const draftKey = `file:${thread.id}`;
  const draft = useThreadDraft(draftKey);
  const updateDraft = useThreadDrafts((state) => state.update);
  const changeText = useCallback(
    (text: string) => updateDraft(draftKey, { text }),
    [draftKey, updateDraft],
  );
  const send = useCallback((body: string) => actions.reply(thread.id, body), [actions, thread.id]);
  const sendAgain = useCallback(() => void actions.sendAgain(thread), [actions, thread]);
  const setClosed = useCallback(
    (closed: boolean) => void actions.resolve(thread.id, closed),
    [actions, thread.id],
  );
  const minimise = useCallback(() => onMinimise?.(thread.id), [onMinimise, thread.id]);
  const { markRead } = actions;
  const boxRef = useMarkRead(thread, markRead);
  const isOutdated = thread.placement?.outdated === true;
  return (
    <FileThreadCard testID={`file-thread-${thread.id}`}>
      {isOutdated ? (
        <Text style={styles.outdated} testID="file-thread-outdated">
          {t("fileThreads.outdatedHint")}
        </Text>
      ) : null}
      <ThreadBox
        ref={boxRef}
        quote={isOutdated ? thread.anchor.quote : null}
        title={thread.agentTitle ?? undefined}
        messages={thread.messages}
        progress={progressOf(thread, t("threads.notAnswered"))}
        answeredByFork={thread.answeredBy === "fork"}
        closed={thread.status === "resolved"}
        autoFocus={false}
        forkRefusal={thread.answeredBy === "fork" ? null : t("threads.forkOnlyNew")}
        draft={draft.text}
        onDraftChange={changeText}
        onSend={send}
        onSendAgain={sendAgain}
        onSetClosed={setClosed}
        onMinimise={onMinimise ? minimise : undefined}
      />
    </FileThreadCard>
  );
}

export function FileThreadCard({ children, testID }: { children: ReactNode; testID: string }) {
  return (
    <View style={styles.card} testID={testID}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius["2xl"],
  },
  outdated: {
    color: theme.colors.palette.amber[500],
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[3],
  },
}));
