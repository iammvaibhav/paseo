import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { FlatList, Text, View, type ListRenderItemInfo } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { useRowPointer } from "@/components/settings/row-header";
import { SPACING } from "@/styles/theme";
import { TOPIC_LIST_DATASET } from "./list-keys";
import {
  groupLogByDay,
  OUTCOME_LABELS,
  outcomeLog,
  outcomePrefix,
  peopleLine,
  timeLabel,
  type LogEntry,
  type LogItem,
  type OutcomeKind,
} from "./model";
import { TopicRowFrame, TopicRowHeading } from "./topic-row";
import type { Topic } from "./types";

const itemKey = (item: LogItem) => item.key;
const FULL_HEIGHT = { flex: 1 } as const;

/** Where a jump lands in the list: below the day's heading, not against the edge. */
const REVEAL_POSITION = 0.3;

/** The log: every outcome, newest day first, including earlier rounds of a topic opened again. */
export function SettledList({
  topics,
  outcome,
  today,
  selectedId,
  onOpen,
}: {
  topics: readonly Topic[];
  outcome: OutcomeKind | null;
  today: number;
  selectedId: string | null;
  onOpen(topicId: string): void;
}) {
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlatList<LogItem>>(null);
  const items = useMemo(
    () => groupLogByDay(outcomeLog(topics, outcome), today),
    [outcome, today, topics],
  );
  const isOpenedHere = useRef<string | null>(null);
  const open = useCallback(
    (topicId: string) => {
      isOpenedHere.current = topicId;
      onOpen(topicId);
    },
    [onOpen],
  );

  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    // A row the user pressed is already in view.
    if (!selectedId || isOpenedHere.current === selectedId) return;
    const index = itemsRef.current.findIndex(
      (item) => item.type === "entry" && item.entry.topic.id === selectedId,
    );
    if (index < 0) return;
    listRef.current?.scrollToIndex({ index, viewPosition: REVEAL_POSITION, animated: false });
  }, [selectedId]);
  // Rows far down have not been measured yet. Going near them first draws them.
  const handleScrollFailed = useCallback(
    (failure: { index: number; averageItemLength: number }) => {
      listRef.current?.scrollToOffset({
        offset: failure.index * failure.averageItemLength,
        animated: false,
      });
      requestAnimationFrame(() => {
        if (failure.index >= itemsRef.current.length) return;
        listRef.current?.scrollToIndex({
          index: failure.index,
          viewPosition: REVEAL_POSITION,
          animated: false,
        });
      });
    },
    [],
  );

  const firstEntryKey = items.find((item) => item.type === "entry")?.key;
  const selectedKey = items.find(
    (item) => item.type === "entry" && item.entry.topic.id === selectedId,
  )?.key;
  const tabStopKey = selectedKey ?? firstEntryKey;
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<LogItem>) => {
      if (item.type === "day") {
        return (
          <Text style={styles.day} accessibilityRole="header">
            {item.label}
          </Text>
        );
      }
      return (
        <LogRow
          entry={item.entry}
          selected={item.entry.topic.id === selectedId}
          isTabStop={item.key === tabStopKey}
          onOpen={open}
        />
      );
    },
    [open, selectedId, tabStopKey],
  );
  const contentStyle = useMemo(
    () => ({ paddingBottom: insets.bottom + SPACING[6] }),
    [insets.bottom],
  );
  return (
    <View style={FULL_HEIGHT} dataSet={TOPIC_LIST_DATASET}>
      <FlatList
        ref={listRef}
        data={items}
        keyExtractor={itemKey}
        renderItem={renderItem}
        onScrollToIndexFailed={handleScrollFailed}
        contentContainerStyle={contentStyle}
        keyboardShouldPersistTaps="handled"
        testID="topics-settled-list"
      />
    </View>
  );
}

const LogRow = memo(function LogRow({
  entry,
  selected,
  isTabStop,
  onOpen,
}: {
  entry: LogEntry;
  selected: boolean;
  isTabStop: boolean;
  onOpen(topicId: string): void;
}) {
  const pointer = useRowPointer();
  const { topic, kind, line } = entry;
  const press = useCallback(() => onOpen(topic.id), [onOpen, topic.id]);
  const time = timeLabel(entry.at);
  const people = peopleLine(topic);
  const meta = entry.reopened ? `Open again · ${people}` : people;
  return (
    <TopicRowFrame
      topic={topic}
      rowId={entry.key}
      accessibilityLabel={`${topic.title}, ${OUTCOME_LABELS[kind]}, ${line}, ${time}, ${meta}`}
      selected={selected}
      isTabStop={isTabStop}
      onPress={press}
      pointer={pointer}
    >
      <TopicRowHeading title={topic.title} trailing={time} />
      <Text style={styles.outcome}>
        <Text style={styles.kind}>{outcomePrefix(kind, line)}</Text>
        {line}
      </Text>
      <Text style={styles.meta} numberOfLines={1}>
        {meta}
      </Text>
    </TopicRowFrame>
  );
});

const LINE_RATIO = 1.45;

const styles = StyleSheet.create((theme) => ({
  day: {
    marginTop: theme.spacing[6],
    marginBottom: theme.spacing[1],
    paddingHorizontal: theme.spacing[2] + theme.spacing[3],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  outcome: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * LINE_RATIO),
  },
  kind: {
    color: theme.colors.foreground,
  },
  meta: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
}));
