import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  ScrollView,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import ArrowDownWideNarrow from "lucide-react-native/icons/arrow-down-wide-narrow";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { withContentDrag } from "@/components/ui/content-drag";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { StatusDot, STATUS_DOT_SIZE } from "@/components/ui/status-dot";
import { SortableList, useDragScrollContainer, type SortableListRenderItemInfo } from "@/dnd";
import { ICON_SIZE, SPACING } from "@/styles/theme";
import { TOPIC_LIST_DATASET } from "./list-keys";
import {
  compareByPriority,
  isSortedByPriority,
  OPEN_STATES,
  orderGroup,
  recentlySettled,
  STATE_LABELS,
  type OpenState,
} from "./model";
import { useTopicFade } from "./motion";
import { revealRow } from "./reveal-row";
import type { TopicRowActions } from "./topic-menu";
import { TopicRow } from "./topic-row";
import type { Topic, TopicState } from "./types";

// Rows drag to reorder, so the list stops scrolling while a drag holds the touch.
const TopicScrollView = withContentDrag(ScrollView) as ReturnType<
  typeof withContentDrag<ScrollViewProps, ScrollView>
>;
const ThemedPriority = withUnistyles(ArrowDownWideNarrow);

const topicKey = (topic: Topic) => topic.id;

/** Topics picked for a bulk drop, with the revision the user saw when picking them. */
export type TopicSelection = ReadonlyMap<string, number>;

export interface OpenListProps {
  /** What the search and filters leave. */
  topics: readonly Topic[];
  /** The rows are part of their groups only, so their order cannot be changed. */
  isNarrowed: boolean;
  today: number;
  selectedId: string | null;
  /** Null while rows open topics instead of being picked. */
  selection: TopicSelection | null;
  actions: TopicRowActions;
  /** Saves a group's new order. */
  onReorder(group: readonly Topic[]): void;
  onOpen(topicId: string): void;
  onToggle(topic: Topic): void;
}

/** Tells which topics changed state since the last commit. Their rows fade in where they land. */
function useArrivals(topics: readonly Topic[]): (topic: Topic) => boolean {
  const states = useRef<ReadonlyMap<string, TopicState>>(new Map());
  useEffect(() => {
    states.current = new Map(topics.map((topic) => [topic.id, topic.state]));
  }, [topics]);
  return useCallback((topic: Topic) => {
    const previous = states.current.get(topic.id);
    return previous !== undefined && previous !== topic.state;
  }, []);
}

/** Keeps the open topic's row on screen when another topic opens or it moves to another group. */
function useRevealSelected(selectedId: string | null, selectedState: TopicState | undefined) {
  const scrollRef = useRef<ScrollView>(null);
  const rowRef = useRef<View>(null);
  const offsetRef = useRef(0);
  const shownIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!selectedId) return;
    const isSameTopic = shownIdRef.current === selectedId;
    shownIdRef.current = selectedId;
    revealRow(scrollRef.current, rowRef.current, offsetRef.current, isSameTopic);
  }, [selectedId, selectedState]);
  return { scrollRef, rowRef, offsetRef };
}

export function OpenList({
  topics,
  isNarrowed,
  today,
  selectedId,
  selection,
  actions,
  onReorder,
  onOpen,
  onToggle,
}: OpenListProps) {
  const insets = useSafeAreaInsets();
  const selectedState = topics.find((topic) => topic.id === selectedId)?.state;
  const { scrollRef, rowRef, offsetRef } = useRevealSelected(selectedId, selectedState);
  const { scrollProps, ScrollScope } = useDragScrollContainer({ scrollRef, axis: "vertical" });
  const hasArrived = useArrivals(topics);
  const fade = useTopicFade();

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      offsetRef.current = event.nativeEvent.contentOffset.y;
      scrollProps.onScroll(event);
    },
    [offsetRef, scrollProps],
  );

  const groups = useMemo(
    () => OPEN_STATES.map((state) => ({ state, topics: orderGroup(topics, state) })),
    [topics],
  );
  const hasOpen = groups.some((group) => group.topics.length > 0);
  const recent = useMemo(() => recentlySettled(topics, today, hasOpen), [hasOpen, today, topics]);
  const shown = [...groups.flatMap((group) => group.topics), ...recent.topics];
  const tabStopId = shown.some((topic) => topic.id === selectedId) ? selectedId : shown[0]?.id;

  const renderRow = useCallback(
    (topic: Topic, place: { isFirst: boolean; isLast: boolean }, isDragging: boolean) => (
      <Animated.View entering={!isDragging && hasArrived(topic) ? fade : undefined}>
        <TopicRow
          topic={topic}
          today={today}
          selected={topic.id === selectedId}
          isTabStop={topic.id === tabStopId}
          checked={selection && topic.state !== "settled" ? selection.has(topic.id) : undefined}
          dragging={isDragging}
          canMoveUp={!isNarrowed && !place.isFirst}
          canMoveDown={!isNarrowed && !place.isLast}
          actions={actions}
          selectedRef={rowRef}
          onOpen={onOpen}
          onToggle={onToggle}
        />
      </Animated.View>
    ),
    [
      actions,
      fade,
      hasArrived,
      isNarrowed,
      onOpen,
      onToggle,
      rowRef,
      selectedId,
      selection,
      tabStopId,
      today,
    ],
  );

  const contentStyle = useMemo(
    () => ({ paddingBottom: insets.bottom + SPACING[6] }),
    [insets.bottom],
  );
  return (
    <TopicScrollView
      {...scrollProps}
      ref={scrollRef}
      onScroll={handleScroll}
      style={styles.scroll}
      contentContainerStyle={contentStyle}
      keyboardShouldPersistTaps="handled"
      testID="topics-open-list"
    >
      <ScrollScope>
        <View dataSet={TOPIC_LIST_DATASET}>
          {groups.map((group) => (
            <OpenGroup
              key={group.state}
              state={group.state}
              topics={group.topics}
              canReorder={!isNarrowed && selection === null}
              showEmpty={!isNarrowed}
              renderRow={renderRow}
              onReorder={onReorder}
            />
          ))}
          {recent.topics.length > 0 ? (
            <View testID="topics-recently-settled">
              <GroupHeader title={recent.title} />
              {recent.topics.map((topic) => (
                <View key={topic.id}>{renderRow(topic, ONLY_ROW, false)}</View>
              ))}
            </View>
          ) : null}
        </View>
      </ScrollScope>
    </TopicScrollView>
  );
}

const ONLY_ROW = { isFirst: true, isLast: true };

function OpenGroup({
  state,
  topics,
  canReorder,
  showEmpty,
  renderRow,
  onReorder,
}: {
  state: OpenState;
  topics: readonly Topic[];
  canReorder: boolean;
  showEmpty: boolean;
  renderRow(
    topic: Topic,
    place: { isFirst: boolean; isLast: boolean },
    isDragging: boolean,
  ): ReactElement;
  onReorder(group: readonly Topic[]): void;
}) {
  const renderItem = useCallback(
    ({ item, index, isDragging }: SortableListRenderItemInfo<Topic>) =>
      renderRow(item, { isFirst: index === 0, isLast: index === topics.length - 1 }, isDragging),
    [renderRow, topics.length],
  );
  const isNeedsYou = state === "needs_you";
  const order = useMemo(
    () =>
      isNeedsYou && topics.length > 1 ? (
        <GroupOrder topics={topics} canReorder={canReorder} onReorder={onReorder} />
      ) : null,
    [canReorder, isNeedsYou, onReorder, topics],
  );
  if (topics.length === 0 && !(isNeedsYou && showEmpty)) return null;
  return (
    <View testID={`topics-group-${state}`}>
      <GroupHeader title={STATE_LABELS[state]} urgent={isNeedsYou && topics.length > 0}>
        {order}
      </GroupHeader>
      {topics.length === 0 ? (
        <Text style={styles.nothing} testID="topics-nothing-needs-you">
          Nothing needs you
        </Text>
      ) : (
        <SortableList
          data={topics}
          keyExtractor={topicKey}
          renderItem={renderItem}
          onReorder={onReorder}
          disabled={!canReorder}
          testID={`topics-sortable-${state}`}
        />
      )}
    </View>
  );
}

/** Says how the group is ordered, and puts a hand-placed group back in order of priority. */
function GroupOrder({
  topics,
  canReorder,
  onReorder,
}: {
  topics: readonly Topic[];
  canReorder: boolean;
  onReorder(group: readonly Topic[]): void;
}) {
  const sortByPriority = useCallback(
    () => onReorder([...topics].sort(compareByPriority)),
    [onReorder, topics],
  );
  const isSorted = isSortedByPriority(topics);
  if (!isSorted && !canReorder) return null;
  if (!isSorted) {
    return (
      <Button
        variant="ghost"
        size="sm"
        leftIcon={ArrowDownWideNarrow}
        onPress={sortByPriority}
        style={styles.orderButton}
        testID="topics-sort-by-priority"
      >
        Sort by priority
      </Button>
    );
  }
  return (
    <View style={styles.order}>
      <ThemedPriority size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
      <Text style={styles.orderText}>Priority</Text>
    </View>
  );
}

function GroupHeader({
  title,
  urgent = false,
  children,
}: {
  title: string;
  urgent?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={styles.groupHeader}>
      {urgent ? <StatusDot tone="warning" slotWidth={STATUS_DOT_SIZE} /> : null}
      <Text
        style={[styles.groupTitle, urgent && styles.groupTitleUrgent]}
        accessibilityRole="header"
      >
        {title}
      </Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  scroll: {
    flex: 1,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    // As tall as the button it can hold, so the rows stay put when the order changes.
    minHeight: CONTROL_HEIGHTS.sm,
    marginTop: theme.spacing[4],
    paddingHorizontal: theme.spacing[2] + theme.spacing[3],
  },
  groupTitle: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  groupTitleUrgent: {
    color: theme.colors.statusWarning,
    fontWeight: theme.fontWeight.medium,
  },
  order: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  orderText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  // Its label ends on the rows' trailing rail.
  orderButton: {
    marginRight: -theme.spacing[3],
  },
  nothing: {
    paddingHorizontal: theme.spacing[2] + theme.spacing[3],
    paddingVertical: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
