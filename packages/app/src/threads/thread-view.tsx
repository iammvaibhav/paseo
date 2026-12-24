import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import Check from "lucide-react-native/icons/check";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DocThread, DocThreadMessage } from "@getpaseo/protocol/doc-threads/types";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { InlineReviewEditor } from "@/review/surface";
import type { Theme } from "@/styles/theme";

const ThemedSpinner = withUnistyles(LoadingSpinner);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** What a thread box can do. Each resolves false when the host refused, after saying why. */
export interface ThreadActions {
  reply(threadId: string, body: string): Promise<boolean>;
  resolve(threadId: string, resolved: boolean): Promise<boolean>;
  sendAgain(thread: DocThread): Promise<boolean>;
}

/**
 * The thread box: its messages, whether the agent is on it, and a reply box.
 * It knows nothing about what the thread is anchored to.
 */
export function ThreadView({ thread, actions }: { thread: DocThread; actions: ThreadActions }) {
  const { t } = useTranslation();
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState("");
  const resolved = thread.status === "resolved";
  const agent = thread.agentTitle ?? t("fileThreads.agent");
  const startReply = useCallback(() => setReplying(true), []);
  const cancelReply = useCallback(() => {
    setReplying(false);
    setDraft("");
  }, []);
  const sendReply = useCallback(
    async (body: string) => {
      if (await actions.reply(thread.id, body)) cancelReply();
    },
    [cancelReply, actions, thread.id],
  );
  const toggleResolved = useCallback(
    () => void actions.resolve(thread.id, !resolved),
    [actions, resolved, thread.id],
  );
  return (
    <View style={styles.card} testID={`file-thread-${thread.id}`}>
      {thread.placement?.outdated ? (
        <>
          <Text style={styles.outdated} testID="file-thread-outdated">
            {t("fileThreads.outdatedHint")}
          </Text>
          <Text style={styles.quote} numberOfLines={4}>
            {thread.anchor.quote}
          </Text>
        </>
      ) : null}
      {thread.messages.map((message) => (
        <ThreadMessage key={`${message.author}:${message.ts}`} message={message} agent={agent} />
      ))}
      <ThreadDelivery thread={thread} actions={actions} agent={agent} />
      {replying ? (
        <InlineReviewEditor
          body={draft}
          onChangeBody={setDraft}
          onCancel={cancelReply}
          onSave={sendReply}
          testID="file-thread-reply-editor"
        />
      ) : (
        <View style={styles.actions}>
          <Button
            size="sm"
            variant="ghost"
            leftIcon={resolved ? RotateCcw : Check}
            onPress={toggleResolved}
            testID="file-thread-resolve"
          >
            {resolved ? t("fileThreads.reopen") : t("fileThreads.resolve")}
          </Button>
          <Button size="sm" variant="secondary" onPress={startReply} testID="file-thread-reply">
            {t("fileThreads.reply")}
          </Button>
        </View>
      )}
    </View>
  );
}

function ThreadMessage({ message, agent }: { message: DocThreadMessage; agent: string }) {
  const { t } = useTranslation();
  const date = useMemo(() => new Date(message.ts), [message.ts]);
  const time = useTimeAgo(date);
  return (
    <View style={styles.message} testID={`file-thread-message-${message.author}`}>
      <View style={styles.header}>
        <Text style={styles.author} numberOfLines={1}>
          {message.author === "user" ? t("fileThreads.you") : agent}
        </Text>
        <Text style={styles.context}>{time}</Text>
      </View>
      <MarkdownRenderer text={message.body} compact />
    </View>
  );
}

/** The user's last message: the agent is on it, could not take it, or never got it. */
function ThreadDelivery({
  thread,
  actions,
  agent,
}: {
  thread: DocThread;
  actions: ThreadActions;
  agent: string;
}) {
  const { t } = useTranslation();
  const sendAgain = useCallback(() => void actions.sendAgain(thread), [actions, thread]);
  if (thread.status === "resolved" || thread.messages.at(-1)?.author !== "user") return null;
  if (thread.delivery?.state === "working") {
    return (
      <View style={styles.working} testID="file-thread-working">
        <ThemedSpinner size={14} uniProps={mutedIcon} />
        <Text style={styles.context}>{t("fileThreads.working", { agent })}</Text>
      </View>
    );
  }
  return (
    <View style={styles.working} testID="file-thread-undelivered">
      <Text style={styles.failure}>{thread.delivery?.error ?? t("fileThreads.notAnswered")}</Text>
      <Button size="sm" variant="ghost" onPress={sendAgain} testID="file-thread-send-again">
        {t("fileThreads.sendAgain")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[2],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  message: { gap: theme.spacing[1] },
  author: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  context: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  outdated: { color: theme.colors.palette.amber[500], fontSize: theme.fontSize.sm },
  quote: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    paddingLeft: theme.spacing[2],
    borderLeftWidth: 2,
    borderLeftColor: theme.colors.border,
  },
  working: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  failure: { flex: 1, color: theme.colors.destructive, fontSize: theme.fontSize.sm },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
}));
