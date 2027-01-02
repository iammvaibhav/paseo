import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { useIsFocused } from "expo-router/react-navigation";
import { StyleSheet } from "react-native-unistyles";
import { BackHeader } from "@/components/headers/back-header";
import { ScreenHeader } from "@/components/headers/screen-header";
import { LoadingState } from "@/components/ui/loading-state";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { systemBackPress } from "@/components/ui/isolated-bottom-sheet-modal/back-press";
import { SETTINGS_LIST_AND_ITEM_MIN_WIDTH, SETTINGS_LIST_COLUMN_WIDTH } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { usePaneFindShortcut } from "@/pane-find";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { WindowChromeRegion } from "@/utils/desktop-window";
import { toErrorMessage } from "@/utils/error-messages";
import { DetailPane, type DetailPaneProps } from "./detail-pane";
import { focusTopicRow, useTopicListKeys } from "./list-keys";
import { ListPane } from "./list-pane";
import { TopicsNotice } from "./list-states";
import { MergeSheet } from "./merge-sheet";
import {
  findTopic,
  movedGroup,
  OPEN_STATES,
  orderGroup,
  recentlySettled,
  toVersion,
} from "./model";
import { openTopic, openTopicList } from "./navigation";
import { useToday } from "./today";
import type { TopicRowActions } from "./topic-menu";
import type { Topic, TopicCommand } from "./types";
import { useTopics } from "./use-topics";
import { useTopicsView, type TopicsTab } from "./view-state";

/** The narrowest open topic that still reads well beside the list. */
const DETAIL_MIN_WIDTH = 480;
const SPLIT_MIN_WIDTH = SETTINGS_LIST_COLUMN_WIDTH + DETAIL_MIN_WIDTH;

export interface TopicsScreenProps {
  /** The open topic, from the address. A merged topic's old id opens what it became. */
  topicId?: string;
  /** Adds a Watches tab that shows this in place of the topics. */
  watches?: ReactNode;
}

/**
 * Every host's topics: what needs the user, what is under way, and the log of what was decided. The
 * list stays beside the open topic where both fit, and the topic covers it elsewhere.
 */
export function TopicsScreen(props: TopicsScreenProps) {
  const isFocused = useIsFocused();
  // Kept once shown, so a look at a discussion and back finds the list where it was.
  if (!useLatchedBoolean(isFocused)) return <View style={styles.screen} />;
  return <TopicsContent {...props} isFocused={isFocused} />;
}

/** Whether the list and a topic fit side by side, from the screen's own width once it is known. */
function useSplit() {
  const windowIsWide = useViewportSnapshot().width >= SETTINGS_LIST_AND_ITEM_MIN_WIDTH;
  const [width, setWidth] = useState<number | null>(null);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);
  return { isSplit: width === null ? windowIsWide : width >= SPLIT_MIN_WIDTH, onLayout };
}

/** List-level commands. They have no place of their own to show a refusal, so a toast does. */
function useTopicRowActions() {
  const send = useTopics((state) => state.send);
  const toast = useToast();
  const [mergeFromId, setMergeFromId] = useState<string | null>(null);
  const run = useCallback(
    (command: TopicCommand) => {
      send(command).catch((error: unknown) => toast.error(toErrorMessage(error)));
    },
    [send, toast],
  );
  const reorder = useCallback(
    (group: readonly Topic[]) => run({ op: "reorder", items: group.map(toVersion) }),
    [run],
  );
  const actions = useMemo<TopicRowActions>(
    () => ({
      move: (topic, step) => {
        const items = movedGroup(useTopics.getState().topics, topic, step);
        if (items) run({ op: "reorder", items });
      },
      merge: (topic) => setMergeFromId(topic.id),
      close: (topic) => run({ op: "close", ...toVersion(topic) }),
    }),
    [run],
  );
  const endMerge = useCallback(() => setMergeFromId(null), []);
  return { actions, reorder, mergeFromId, endMerge };
}

/**
 * The topic the detail shows. The address names it. Beside the list, a screen opened without one
 * keeps the last topic, or the first that needs the user: chosen once, so a list that reorders
 * itself never swaps the decision under the pointer.
 */
function useShownTopic(
  topics: readonly Topic[],
  topicId: string | undefined,
  isSplit: boolean,
  today: number,
) {
  const [keptId, setKeptId] = useState<string | null>(topicId ?? null);
  if (topicId && topicId !== keptId) setKeptId(topicId);
  if (isSplit && !topicId && !keptId) {
    const first =
      OPEN_STATES.map((state) => orderGroup(topics, state)[0]).find(Boolean) ??
      recentlySettled(topics, today, false).topics[0];
    if (first) setKeptId(first.id);
  }
  const requestedId = topicId ?? (isSplit ? keptId : null);
  return {
    requestedId,
    shown: useMemo(() => findTopic(topics, requestedId), [requestedId, topics]),
    lastId: keptId,
  };
}

/** Brings the list to a topic that was opened from elsewhere, such as its card in a chat. */
function usePlaceOpenedTopic(topic: Topic | null, topicId: string | undefined, today: number) {
  const placedId = useRef<string | undefined>(undefined);
  const setTab = useTopicsView((state) => state.setTab);
  const clear = useTopicsView((state) => state.clear);
  useEffect(() => {
    if (!topicId) placedId.current = undefined;
    if (!topicId || !topic || placedId.current === topicId) return;
    placedId.current = topicId;
    clear();
    const isInLog =
      topic.state === "settled" &&
      !recentlySettled([topic], today, true).topics.some(({ id }) => id === topic.id);
    setTab(isInLog ? "settled" : "open");
  }, [clear, setTab, today, topic, topicId]);
  // A row the user pressed is in the list they are looking at.
  return useCallback((id: string) => {
    placedId.current = id;
    openTopic(id);
  }, []);
}

/** Which of the list and the topic are on screen, and what the list shows. */
function resolvePanes(input: {
  tab: TopicsTab;
  hasWatches: boolean;
  hasTopics: boolean;
  topicId: string | undefined;
  isSplit: boolean;
}): { tab: TopicsTab; showsList: boolean; showsDetail: boolean } {
  // A topic named by the address wins over Watches, so a card in a chat always opens its topic.
  const showsWatches = input.tab === "watches" && input.hasWatches && !input.topicId;
  if (showsWatches) return { tab: "watches", showsList: true, showsDetail: false };
  const tab = input.tab === "watches" ? "open" : input.tab;
  if (input.isSplit) return { tab, showsList: true, showsDetail: input.hasTopics };
  const showsDetail = input.topicId !== undefined;
  return { tab, showsList: !showsDetail, showsDetail };
}

function TopicsContent({
  topicId,
  watches,
  isFocused,
}: TopicsScreenProps & { isFocused: boolean }) {
  const topics = useTopics((state) => state.topics);
  const today = useToday();
  const { isSplit, onLayout } = useSplit();
  const { shown, requestedId, lastId } = useShownTopic(topics, topicId, isSplit, today);
  const open = usePlaceOpenedTopic(shown, topicId, today);
  const { actions, reorder, mergeFromId, endMerge } = useTopicRowActions();
  const storedTab = useTopicsView((state) => state.tab);
  const setTab = useTopicsView((state) => state.setTab);
  const searchRef = useRef<EditingTextInputHandle>(null);

  const { tab, showsList, showsDetail } = resolvePanes({
    tab: storedTab,
    hasWatches: Boolean(watches),
    hasTopics: topics.length > 0,
    topicId,
    isSplit,
  });

  const changeTab = useCallback(
    (next: TopicsTab) => {
      setTab(next);
      // Watches replace the topic, so the address stops naming it.
      if (next === "watches" && topicId) openTopicList();
    },
    [setTab, topicId],
  );
  const goBack = useCallback(() => {
    openTopicList();
    if (lastId) focusTopicRow(lastId);
  }, [lastId]);
  const leaveTopic = useCallback(() => {
    if (isSplit) {
      if (lastId) focusTopicRow(lastId);
      return false;
    }
    if (!topicId) return false;
    goBack();
    return true;
  }, [goBack, isSplit, lastId, topicId]);
  useTopicListKeys({ active: isFocused, onEscape: leaveTopic });
  useEffect(
    () => (isFocused ? systemBackPress.subscribe(leaveTopic) : undefined),
    [isFocused, leaveTopic],
  );
  const focusSearch = useCallback(() => {
    if (!showsList || !searchRef.current) return false;
    searchRef.current.focus();
    return true;
  }, [showsList]);
  usePaneFindShortcut({ active: isFocused, onShortcut: focusSearch });

  const mergeFrom = mergeFromId ? findTopic(topics, mergeFromId) : null;
  const handleMerged = useCallback(
    (into: Topic) => {
      endMerge();
      open(into.id);
    },
    [endMerge, open],
  );

  const isBesideDetail = isSplit && showsDetail;
  return (
    <View style={styles.screen} onLayout={onLayout} testID="topics-screen">
      <View
        style={[
          isBesideDetail ? styles.listColumn : styles.fill,
          // Hidden, not removed: going back finds the same rows at the same place.
          !showsList && styles.hidden,
        ]}
      >
        <WindowChromeRegion corners={isBesideDetail ? "top-left" : "both"}>
          <ListPane
            topics={topics}
            today={today}
            tab={tab}
            selectedId={shown?.id ?? null}
            actions={actions}
            searchRef={searchRef}
            watches={watches}
            onTab={changeTab}
            onReorder={reorder}
            onOpen={open}
          />
        </WindowChromeRegion>
      </View>
      {showsDetail ? (
        <View style={styles.fill}>
          <WindowChromeRegion corners={isSplit ? "top-right" : "both"}>
            <DetailSlot
              topic={shown}
              isRequested={requestedId !== null}
              topics={topics}
              today={today}
              onBack={isSplit ? null : goBack}
              actions={actions}
            />
          </WindowChromeRegion>
        </View>
      ) : null}
      {mergeFrom ? (
        <MergeSheet
          key={mergeFrom.id}
          from={mergeFrom}
          topics={topics}
          onClose={endMerge}
          onMerged={handleMerged}
        />
      ) : null}
    </View>
  );
}

function DetailSlot({
  topic,
  isRequested,
  ...pane
}: Omit<DetailPaneProps, "topic"> & { topic: Topic | null; isRequested: boolean }) {
  if (!topic) return <MissingTopic isRequested={isRequested} onBack={pane.onBack} />;
  return <DetailPane key={topic.id} topic={topic} {...pane} />;
}

/** The address names a topic that is not here: still loading, offline, or gone. */
function MissingTopic({
  isRequested,
  onBack,
}: {
  isRequested: boolean;
  onBack: (() => void) | null;
}) {
  const loading = useTopics((state) => state.loading);
  const error = useTopics((state) => state.error);
  const refresh = useTopics((state) => state.refresh);
  let content = (
    <TopicsNotice
      title={isRequested ? "This topic is not here" : "No topic is open"}
      detail={isRequested ? "It may belong to a host this device cannot reach." : undefined}
      action={onBack ? "Show all topics" : undefined}
      onAction={onBack ?? undefined}
      testID="topic-missing"
    />
  );
  if (loading) {
    content = <LoadingState accessibilityLabel="Loading topic" testID="topic-loading" />;
  } else if (error) {
    content = (
      <TopicsNotice
        title="This topic could not load"
        detail={error}
        action="Retry"
        onAction={refresh}
        testID="topic-load-error"
      />
    );
  }
  return (
    <View style={styles.missing}>
      {onBack ? <BackHeader title="Topics" onBack={onBack} /> : <ScreenHeader borderless />}
      {content}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    flexDirection: "row",
    backgroundColor: theme.colors.surface0,
  },
  fill: {
    flex: 1,
    minWidth: 0,
  },
  listColumn: {
    width: SETTINGS_LIST_COLUMN_WIDTH,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
  },
  hidden: {
    display: "none",
  },
  missing: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
}));
