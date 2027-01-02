import { useCallback, useMemo } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { topicPlaces } from "@getpaseo/protocol/topics";
import { useHostLabel, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useAgentThreads } from "@/threads/use-agent-threads";
import {
  ThreadMessages,
  ThreadTranscript,
  ThreadProgressRow,
  type ThreadBoxMessage,
} from "@/threads/thread-box";
import { progressOf, WAITING } from "@/threads/state";
import { useMarkRead } from "@/threads/use-mark-read";
import { momentLabel, sourceLabel, sourceKey } from "./model";
import { openTopicSource } from "./navigation";
import type { Topic, TopicSource } from "./types";

/** A question is visible during the RPC, then in the outbox, then in the owner's real thread. */
export function TopicChat({
  topic,
  optimistic,
  inline,
}: {
  topic: Topic;
  optimistic: string | null;
  inline: boolean;
}) {
  const { t } = useTranslation();
  const anchor = chatSource(topic);
  const serverId = anchor?.serverId ?? topic.owner.serverId;
  const online = useHostRuntimeIsConnected(serverId);
  const model = useAgentThreads(serverId, anchor?.agentId ?? null);
  const thread = model?.threads.find((row) => row.id === anchor?.threadId);
  const again = useCallback(() => {
    if (thread && model) void model.sendAgain(thread);
  }, [thread, model]);
  const mark = useCallback((id: string) => model?.markRead(id), [model]);
  const read = useMarkRead({ id: thread?.id ?? "", unread: thread?.unread }, mark);
  const messages = useMemo(() => {
    const rows: ThreadBoxMessage[] = thread ? [...thread.messages] : [];
    const last = rows.at(-1);
    const seen = new Set(rows.map((m) => m.id));
    for (const s of topic.sources) {
      if (!s.preview) continue;
      if (!belongs(s, anchor)) continue;
      if (s.commentId && seen.has(s.commentId)) continue;
      if (!s.threadId && last?.author === "user" && last.body === s.preview) continue;
      rows.push({
        id: s.commentId ?? s.itemId,
        body: s.preview,
        author: s.author ?? "user",
        ts: s.at,
      });
    }
    if (optimistic && rows.at(-1)?.body !== optimistic)
      rows.push({ body: optimistic, ts: "sending", author: "user" });
    return rows;
  }, [thread, anchor, topic.sources, optimistic]);
  const pending = optimistic !== null || topic.sources.some((s) => s.fromTopic && !s.threadId);
  const progress = thread ? progressOf(thread, t("threads.notAnswered")) : null;
  const visibleProgress = pending ? WAITING : progress;
  return (
    <View style={inline ? styles.inline : styles.chat} testID="topic-chat">
      <View style={styles.header} ref={read}>
        <Text style={styles.heading}>Chat with {topic.owner.name}</Text>
        {!online ? <Text style={styles.meta}>Host offline</Text> : null}
      </View>
      {!messages.length ? (
        <Text style={styles.meta}>Ask a question here without changing the decision.</Text>
      ) : null}
      <Messages
        inline={inline}
        messages={messages}
        progress={visibleProgress}
        again={again}
        offline={!online}
      />
      {!online ? (
        <Text style={styles.meta}>
          Showing saved messages. New questions will be delivered when the host reconnects.
        </Text>
      ) : null}
    </View>
  );
}

function chatSource(topic: Topic) {
  return (
    topic.sources.find(
      (s) =>
        s.threadId &&
        s.serverId === topic.owner.serverId &&
        (s.answeringAgentId ?? s.agentId) === topic.owner.agentId,
    ) ?? topic.sources.find((s) => s.fromTopic && s.threadId)
  );
}
function Messages({
  inline,
  offline,
  messages,
  progress,
  again,
}: {
  inline: boolean;
  messages: ThreadBoxMessage[];
  offline: boolean;
  progress: ReturnType<typeof progressOf>;
  again(): void;
}) {
  if (!messages.length) return null;
  if (!inline)
    return (
      <View style={styles.transcript}>
        <ThreadMessages
          messages={messages}
          progress={progress}
          onSendAgain={again}
          embedded
          offline={offline}
        />
      </View>
    );
  return (
    <>
      <ThreadTranscript messages={messages} />
      {progress ? (
        <ThreadProgressRow progress={progress} onSendAgain={again} offline={offline} />
      ) : null}
    </>
  );
}
function belongs(s: TopicSource, anchor?: TopicSource) {
  return s.threadId
    ? s.threadId === anchor?.threadId && s.serverId === anchor.serverId
    : s.fromTopic;
}

export function DiscussionLinks({ topic, today }: { topic: Topic; today: number }) {
  const places = useMemo(
    () =>
      topicPlaces(topic.sources)
        .filter((s) => !s.fromTopic || s.threadId)
        .toReversed(),
    [topic.sources],
  );
  if (!places.length) return null;
  return (
    <DropdownMenu compactMode="sheet">
      <DropdownMenuTrigger
        accessibilityLabel={`Chat links (${places.length})`}
        style={styles.trigger}
        testID="topic-places"
      >
        <Text style={styles.triggerText}>Links {places.length}</Text>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="end" width={320} sheetTitle="Chat links" scrollable>
        {places.map((source, index) => (
          <SourceLink
            key={sourceKey(source)}
            topic={topic}
            source={source}
            today={today}
            index={index}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
function SourceLink({
  topic,
  source,
  today,
  index,
}: {
  topic: Topic;
  source: TopicSource;
  today: number;
  index: number;
}) {
  const open = useCallback(() => openTopicSource(source), [source]);
  const host = useHostLabel(source.serverId);
  const label = source.serverId !== topic.owner.serverId && host !== source.serverId ? host : null;
  const detail = [sourceLabel(topic, source), label, momentLabel(source.at, today)]
    .filter(Boolean)
    .join(" · ");
  return (
    <DropdownMenuItem onSelect={open} testID={`topic-source-${index}`}>
      <View>
        <Text style={styles.heading} numberOfLines={2}>
          {source.preview?.slice(0, 70) ?? (source.threadId ? "Side thread" : "Open in chat")}
        </Text>
        <Text style={styles.meta} numberOfLines={1}>
          {detail} ↗
        </Text>
      </View>
    </DropdownMenuItem>
  );
}
const styles = StyleSheet.create((theme) => ({
  chat: { flex: 1, minHeight: 0, gap: theme.spacing[2] },
  inline: { gap: theme.spacing[3] },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  heading: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
  },
  transcript: { flex: 1, minHeight: 0 },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted, lineHeight: 19 },
  trigger: { paddingHorizontal: theme.spacing[2], paddingVertical: theme.spacing[2] },
  triggerText: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
