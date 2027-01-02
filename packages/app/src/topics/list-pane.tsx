import { useCallback, useMemo, type ReactNode, type Ref } from "react";
import { Text, View } from "react-native";
import ListChecks from "lucide-react-native/icons/list-checks";
import { StyleSheet } from "react-native-unistyles";
import { MenuHeader } from "@/components/headers/menu-header";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/loading-state";
import { SearchField } from "@/components/ui/search-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Shortcut } from "@/components/ui/shortcut";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { isWeb } from "@/constants/platform";
import type { VerticalBarGroupSpec } from "@/window-layout";
import { BulkDropBar, useBulkDrop, type BulkDrop } from "./bulk-drop";
import { describeFilters, FilterMenu } from "./filter-menu";
import { TOPIC_SEARCH_DATASET } from "./list-keys";
import { TopicsNotice } from "./list-states";
import { filterTopics, NO_FILTERS, type TopicFilters } from "./model";
import { OpenList } from "./open-list";
import { SettledList } from "./settled-list";
import type { TopicRowActions } from "./topic-menu";
import type { Topic } from "./types";
import { useTopics } from "./use-topics";
import { useTopicsView, type TopicsTab } from "./view-state";

const FIND_KEYS = ["mod", "F"];
// The find key reaches the app on the web and desktop only.
const findHint = isWeb ? <Shortcut keys={FIND_KEYS} /> : null;

const OPEN_TAB = { value: "open" as const, label: "Open", testID: "topics-tab-open" };
const SETTLED_TAB = { value: "settled" as const, label: "Settled", testID: "topics-tab-settled" };
const WATCHES_TAB = { value: "watches" as const, label: "Watches", testID: "topics-tab-watches" };
const TABS = [OPEN_TAB, SETTLED_TAB];
const TABS_WITH_WATCHES = [OPEN_TAB, WATCHES_TAB, SETTLED_TAB];

export interface ListPaneProps {
  topics: readonly Topic[];
  today: number;
  tab: TopicsTab;
  selectedId: string | null;
  actions: TopicRowActions;
  searchRef: Ref<EditingTextInputHandle>;
  watches?: ReactNode;
  onTab(tab: TopicsTab): void;
  onReorder(group: readonly Topic[]): void;
  onOpen(topicId: string): void;
}

/** The left column, or the whole screen on a phone: search, the tabs, and the list they choose. */
export function ListPane({
  topics,
  today,
  tab,
  selectedId,
  actions,
  searchRef,
  watches,
  onTab,
  onReorder,
  onOpen,
}: ListPaneProps) {
  const query = useTopicsView((state) => state.query);
  const setQuery = useTopicsView((state) => state.setQuery);
  const filters = useTopicsView((state) => state.filters);
  const bulk = useBulkDrop(topics);
  const showsWatches = tab === "watches";
  const showsTopics = !showsWatches && topics.length > 0;

  const barGroups = useMemo<readonly VerticalBarGroupSpec<ReactNode>[]>(
    () =>
      showsTopics
        ? [
            {
              id: "topics-filter",
              chrome: "capsule",
              triggers: [
                {
                  id: "topics-filter",
                  overflow: "never",
                  node: <FilterMenu topics={topics} showsOutcome={tab === "settled"} />,
                },
              ],
            },
          ]
        : [],
    [showsTopics, tab, topics],
  );
  const { stop } = bulk;
  const changeTab = useCallback(
    (next: TopicsTab) => {
      stop();
      onTab(next);
    },
    [onTab, stop],
  );

  return (
    <View style={styles.pane} testID="topics-list-pane">
      <MenuHeader title="Topics" barGroups={barGroups} borderless />
      {showsTopics ? (
        <View style={styles.search} dataSet={TOPIC_SEARCH_DATASET}>
          <SearchField
            ref={searchRef}
            value={query}
            onChangeText={setQuery}
            placeholder="Search topics and decisions"
            clearAccessibilityLabel="Clear search"
            clearOnEscape
            fullWidth
            trailing={query ? null : findHint}
            testID="topics-search-input"
            clearTestID="topics-search-clear"
          />
        </View>
      ) : null}
      <View style={styles.tabs}>
        <SegmentedControl
          size="sm"
          value={tab}
          onValueChange={changeTab}
          options={watches ? TABS_WITH_WATCHES : TABS}
          testID="topics-tabs"
        />
        <View style={styles.tabsGap} />
        {tab === "open" && showsTopics ? <SelectButton bulk={bulk} /> : null}
      </View>
      {showsWatches ? (
        <View style={styles.body}>{watches}</View>
      ) : (
        <>
          <FilterLine filters={filters} tab={tab} />
          <FeedAlert hasTopics={topics.length > 0} />
          <View style={styles.body}>
            <ListBody
              topics={topics}
              query={query}
              filters={filters}
              tab={tab}
              today={today}
              selectedId={selectedId}
              bulk={bulk}
              actions={actions}
              onTab={changeTab}
              onReorder={onReorder}
              onOpen={onOpen}
            />
          </View>
          {tab === "open" && bulk.selection ? <BulkDropBar bulk={bulk} /> : null}
        </>
      )}
    </View>
  );
}

function SelectButton({ bulk }: { bulk: BulkDrop }) {
  const isSelecting = bulk.selection !== null;
  return (
    <Button
      variant="ghost"
      size="sm"
      leftIcon={isSelecting ? null : ListChecks}
      onPress={isSelecting ? bulk.stop : bulk.start}
      disabled={bulk.dropping}
      style={styles.selectButton}
      testID="topics-select"
    >
      {isSelecting ? "Cancel" : "Select"}
    </Button>
  );
}

/** Names the filters in force, so a short list is never mistaken for the whole one. */
function FilterLine({ filters, tab }: { filters: TopicFilters; tab: TopicsTab }) {
  const setFilters = useTopicsView((state) => state.setFilters);
  const clear = useCallback(() => setFilters(NO_FILTERS), [setFilters]);
  const inForce = tab === "settled" ? filters : { ...filters, outcome: null };
  const text = describeFilters(inForce);
  if (!text) return null;
  return (
    <View style={styles.filters} testID="topics-active-filters">
      <Text style={styles.filterText} numberOfLines={1}>
        {text}
      </Text>
      <Button
        variant="ghost"
        size="sm"
        onPress={clear}
        style={styles.selectButton}
        testID="topics-clear-filters"
      >
        Clear
      </Button>
    </View>
  );
}

/** The feed failed while its last topics stay readable. */
function FeedAlert({ hasTopics }: { hasTopics: boolean }) {
  const error = useTopics((state) => state.error);
  const refresh = useTopics((state) => state.refresh);
  if (!error || !hasTopics) return null;
  return (
    <View style={styles.alert}>
      <Alert size="sm" variant="warning" description={error} testID="topics-feed-error">
        <Button variant="outline" size="sm" onPress={refresh} testID="topics-retry">
          Retry
        </Button>
      </Alert>
    </View>
  );
}

function ListBody({
  topics,
  query,
  filters,
  tab,
  today,
  selectedId,
  bulk,
  actions,
  onTab,
  onReorder,
  onOpen,
}: {
  topics: readonly Topic[];
  query: string;
  filters: TopicFilters;
  tab: TopicsTab;
  today: number;
  selectedId: string | null;
  bulk: BulkDrop;
  actions: TopicRowActions;
  onTab(tab: TopicsTab): void;
  onReorder(group: readonly Topic[]): void;
  onOpen(topicId: string): void;
}) {
  const clear = useTopicsView((state) => state.clear);
  const shown = useMemo(() => filterTopics(topics, query, filters), [filters, query, topics]);
  const showSettled = useCallback(() => onTab("settled"), [onTab]);
  if (topics.length === 0) return <EmptyFeed />;

  // `filterTopics` hands back the same list when nothing narrows it.
  const isNarrowed = shown !== topics;
  if (tab === "settled") {
    const { outcome } = filters;
    const hasEntries = shown.some((topic) =>
      topic.outcomes.some((entry) => !outcome || entry.kind === outcome),
    );
    if (!hasEntries) {
      return isNarrowed || outcome ? (
        <TopicsNotice
          title="No decision matches"
          action="Clear search and filters"
          onAction={clear}
          testID="topics-no-matches"
        />
      ) : (
        <TopicsNotice
          title="Nothing settled yet"
          detail="What you decide, finish or drop is kept here by day."
          testID="topics-no-decisions"
        />
      );
    }
    return (
      <SettledList
        topics={shown}
        outcome={outcome}
        today={today}
        selectedId={selectedId}
        onOpen={onOpen}
      />
    );
  }
  if (isNarrowed && !shown.some((topic) => topic.state !== "settled")) {
    const hasSettled = shown.length > 0;
    return (
      <TopicsNotice
        title="No open topic matches"
        action={hasSettled ? "Look in Settled" : "Clear search and filters"}
        onAction={hasSettled ? showSettled : clear}
        testID="topics-no-matches"
      />
    );
  }
  return (
    <OpenList
      topics={shown}
      isNarrowed={isNarrowed}
      today={today}
      selectedId={selectedId}
      selection={bulk.selection}
      actions={actions}
      onReorder={onReorder}
      onOpen={onOpen}
      onToggle={bulk.toggle}
    />
  );
}

/** No topics to show: still loading, failed, not offered by any host, or truly none. */
function EmptyFeed() {
  const loading = useTopics((state) => state.loading);
  const error = useTopics((state) => state.error);
  const available = useTopics((state) => state.available);
  const refresh = useTopics((state) => state.refresh);
  if (loading) return <LoadingState accessibilityLabel="Loading topics" testID="topics-loading" />;
  if (error) {
    return (
      <TopicsNotice
        title="Topics could not load"
        detail={error}
        action="Retry"
        onAction={refresh}
        testID="topics-error"
      />
    );
  }
  if (!available) {
    return (
      <TopicsNotice
        title="No connected host has Topics"
        detail="Connect or update the host that keeps them."
        testID="topics-unavailable"
      />
    );
  }
  return (
    <TopicsNotice
      title="No topics yet"
      detail="An agent opens one when real work or a decision starts, and asks you here."
      testID="topics-empty"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  pane: {
    flex: 1,
    minWidth: 0,
    backgroundColor: theme.colors.surface0,
  },
  search: {
    flexDirection: "row",
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
  },
  tabs: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  tabsGap: {
    flex: 1,
  },
  // The label ends on the trailing rail; its fill grows past it.
  selectButton: {
    marginRight: -theme.spacing[2],
  },
  filters: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    // On the rail of the rows' text.
    paddingHorizontal: theme.spacing[2] + theme.spacing[3],
    paddingTop: theme.spacing[2],
  },
  filterText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  alert: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[3],
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
}));
