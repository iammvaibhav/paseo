import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { TopicEvent } from "@getpaseo/protocol/topics";
import { useHostQuery } from "@/data/host-query";
import { useHostFeature } from "@/runtime/host-features";
import { PressHighlight } from "@/components/ui/press-highlight";
import { momentLabel } from "./model";
import { useTopics } from "./use-topics";
import type { Topic } from "./types";

const LABELS = {
  created: "Created",
  asked: "Asked for a decision",
  approved: "Approved",
  later: "Deferred",
  dropped: "Dropped",
  closed: "Closed",
  changed: "Plan changed",
  failed: "Failed",
  waiting: "Waiting",
  settled: "Settled",
  reopened: "Reopened",
  merged: "Merged",
  withdrawn: "Withdrawn",
};
const PAGE = 5;
export function useTopicLog(topic: Topic) {
  const hub = useTopics((s) => s.hub);
  const supported = useHostFeature(hub, "topicThreads");
  return useHostQuery({
    serverId: hub,
    enabled: supported,
    queryKey: ["topic-log", hub, topic.id, topic.revision],
    staleTimeMs: "untilInvalidated",
    dataShape: "value",
    read: async (client, { signal }) =>
      (await client.syncTopics({ kind: "read", activityId: topic.id }, signal)).activity ?? [],
  });
}
export function TopicLog({ log, today }: { log: ReturnType<typeof useTopicLog>; today: number }) {
  const { data, isError } = log;
  const [limit, setLimit] = useState(PAGE);
  const more = useCallback(() => setLimit((n) => n + PAGE), []);
  if (!data?.length && !isError)
    return (
      <Text style={styles.time}>{log.isLoading ? "Loading changes…" : "No changes yet."}</Text>
    );
  return (
    <View style={styles.log} testID="topic-log">
      {isError ? <Text style={styles.time}>Couldn’t load the log.</Text> : null}
      {data?.slice(0, limit).map((event) => (
        <Change key={`${event.at}:${event.kind}:${event.line}`} event={event} today={today} />
      ))}
      {data && data.length > limit ? (
        <Text style={styles.label} accessibilityRole="button" onPress={more}>
          Show earlier changes ({data.length - limit})
        </Text>
      ) : null}
    </View>
  );
}
function Change({ event, today }: { event: TopicEvent; today: number }) {
  const { kind, at, by, line, action } = event;
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const label =
    kind === "asked" ? `${by ?? "Agent"} asked` : LABELS[kind] + (by ? ` by ${by}` : "");
  const row = (
    <View style={styles.row}>
      <Text style={styles.label}>
        {action && (open ? "▾  " : "▸  ")}
        {label}
        {kind === "created" ? "" : ` · ${line}`}
      </Text>
      <Text style={styles.time}>{momentLabel(at, today)}</Text>
    </View>
  );
  if (!action) return row;
  return (
    <View>
      <PressHighlight accessibilityRole="button" onPress={toggle} testID={`activity-${kind}`}>
        {row}
      </PressHighlight>
      {open ? (
        <Text selectable style={styles.text}>
          {"steps" in action
            ? action.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")
            : `${action.recipient}\n${action.text}`}
        </Text>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  log: { gap: theme.spacing[1] },
  row: {
    gap: theme.spacing[1],
    paddingVertical: theme.spacing[1.5],
  },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
  },
  time: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  text: {
    marginLeft: theme.spacing[4],
    marginBottom: theme.spacing[2],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: 21,
  },
}));
