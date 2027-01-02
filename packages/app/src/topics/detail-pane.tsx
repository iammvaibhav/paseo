import { useCallback, useState, useMemo, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import Animated from "react-native-reanimated";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import CircleCheck from "lucide-react-native/icons/circle-check";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { BackHeader } from "@/components/headers/back-header";
import { ScreenHeader } from "@/components/headers/screen-header";
import { ScreenTitle } from "@/components/headers/screen-title";
import { WideHeaderBarGroups } from "@/components/headers/compact-header";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { PhoneReplyDock } from "@/components/ui/phone-reply";
import { StatusDot, STATUS_DOT_SIZE } from "@/components/ui/status-dot";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE } from "@/styles/theme";
import type { VerticalBarGroupSpec } from "@/window-layout";
import { DecisionButtons, ExactAction, SendError } from "./decision";
import { movedGroup, OUTCOME_LABELS, pendingProposal, STATE_LABELS, topicDate } from "./model";
import { useTopicFade } from "./motion";
import { TopicLog, useTopicLog } from "./activity";
import { TopicChat, DiscussionLinks } from "./discussion";
import { ReplyField } from "./reply-field";
import {
  TopicReferenceItems,
  TopicPeople,
  HeaderMenuTrigger,
  TopicMenuItems,
  type TopicRowActions,
} from "./topic-menu";
import type { Topic, TopicProposal } from "./types";
import { useTopicSend, type TopicSender } from "./use-topic-send";

const ThemedChevron = withUnistyles(ChevronRight);
const LOG_HEADER = { title: "Log" };
const MENU_WIDTH = 220;

export interface DetailPaneProps {
  topic: Topic;
  /** All topics, for the topic's place in its group. */
  topics: readonly Topic[];
  today: number;
  /** Null beside the list, where there is nothing to go back to. */
  onBack: (() => void) | null;
  actions: TopicRowActions;
}

/** One topic in full. Mount it with the topic's id as its `key`. */
export function DetailPane({ topic, topics, today, onBack, actions }: DetailPaneProps) {
  const isCompact = useIsCompactFormFactor();
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const toggleLog = useCallback(() => setLogOpen((value) => !value), []);
  const closeLog = useCallback(() => setLogOpen(false), []);
  const log = useTopicLog(topic);
  const sender = useTopicSend(topic);
  const send = useCallback(
    async (text: string) => {
      setOptimistic(text);
      const accepted = await sender.message(text);
      setOptimistic(null);
      return accepted;
    },
    [sender],
  );
  const proposal = pendingProposal(topic);
  const reply = (
    <View style={styles.reply}>
      <SendError error={sender.error} />
      <ReplyField
        topic={topic}
        sending={sender.sending === "message"}
        disabled={sender.sending !== null}
        onSend={send}
      />
    </View>
  );
  return (
    <View style={styles.pane} testID={`topic-detail-${topic.id}`}>
      <DetailHeader
        topic={topic}
        topics={topics}
        sender={sender}
        onBack={onBack}
        actions={actions}
        today={today}
        logCount={log.data?.length ?? 0}
        toggleLog={toggleLog}
      />
      <View style={styles.split}>
        <View style={styles.main}>
          <View style={styles.main}>
            <TopicIntro topic={topic} today={today} />
            {proposal ? (
              <View style={[styles.column, !isCompact && styles.wideColumn, styles.actionBar]}>
                <DecisionButtons key={proposal.id} proposal={proposal} sender={sender} />
              </View>
            ) : null}
            <View style={[styles.column, !isCompact && styles.wideColumn, styles.chatArea]}>
              <TopicChat topic={topic} optimistic={optimistic} />
            </View>
          </View>
          {isCompact ? (
            <PhoneReplyDock>{reply}</PhoneReplyDock>
          ) : (
            <View style={[styles.column, styles.wideColumn, styles.composer]}>{reply}</View>
          )}
        </View>
        {!isCompact && logOpen ? (
          <ScrollView style={styles.logPane} testID="topic-log-panel">
            <View style={styles.logBody}>
              <Text accessibilityRole="header" style={styles.sectionTitle}>
                Log
              </Text>
              <TopicLog log={log} today={today} />
            </View>
          </ScrollView>
        ) : null}
      </View>
      {isCompact ? (
        <AdaptiveModalSheet
          visible={logOpen}
          onClose={closeLog}
          header={LOG_HEADER}
          testID="topic-log-sheet"
        >
          <TopicLog log={log} today={today} />
        </AdaptiveModalSheet>
      ) : null}
    </View>
  );
}

function TopicIntro({ topic, today }: Pick<DetailPaneProps, "topic" | "today">) {
  const fade = useTopicFade();
  const compact = useIsCompactFormFactor();
  return (
    <ScrollView
      style={styles.intro}
      keyboardShouldPersistTaps="handled"
      testID="topic-detail-scroll"
    >
      <Animated.View entering={fade}>
        <View style={[styles.content, compact ? styles.contentCompact : styles.contentWide]}>
          <TopicSummary topic={topic} today={today} />
          <TopicAsk topic={topic} />
          {topic.mergedFacts?.length ? (
            <View>
              <Text style={styles.sectionTitle}>Earlier facts</Text>
              <FactList facts={topic.mergedFacts} />
            </View>
          ) : null}
        </View>
      </Animated.View>
    </ScrollView>
  );
}

function DetailHeader({
  topic,
  topics,
  sender,
  onBack,
  actions,
  today,
  logCount,
  toggleLog,
}: DetailPaneProps & { sender: TopicSender; logCount: number; toggleLog(): void }) {
  const isCompact = useIsCompactFormFactor();
  const isOpen = topic.state !== "settled";
  const canMoveUp = useMemo(() => movedGroup(topics, topic, -1) !== null, [topic, topics]);
  const canMoveDown = useMemo(() => movedGroup(topics, topic, 1) !== null, [topic, topics]);

  const barGroups = useMemo<readonly VerticalBarGroupSpec<ReactNode>[]>(() => {
    const menu = (
      <DropdownMenu compactMode="sheet">
        <HeaderMenuTrigger icon="more" label="Topic actions" testID="topic-detail-menu" />
        <DropdownMenuContent side="bottom" align="end" width={MENU_WIDTH} sheetTitle={topic.title}>
          {isOpen ? (
            <TopicMenuItems
              topic={topic}
              actions={actions}
              canMoveUp={canMoveUp}
              canMoveDown={canMoveDown}
              showClose={false}
            />
          ) : (
            <TopicReferenceItems topic={topic} />
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
    return [
      {
        id: "topic-actions",
        chrome: "capsule",
        triggers: [{ id: "topic-menu", overflow: "never", node: menu }],
      },
    ];
  }, [actions, canMoveDown, canMoveUp, isOpen, topic]);
  const tools = useMemo(
    () => (
      <View style={styles.tools}>
        <Button variant="ghost" size="sm" onPress={toggleLog} testID="topic-log-button">
          {`Log ${logCount}`}
        </Button>
        <DiscussionLinks topic={topic} today={today} />
        {isOpen ? (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={CircleCheck}
            onPress={sender.close}
            disabled={sender.sending !== null}
            loading={sender.sending === "close"}
            accessibilityLabel="Close topic"
            testID="topic-close"
          >
            {isCompact ? null : "Close topic"}
          </Button>
        ) : null}
      </View>
    ),
    [isOpen, isCompact, sender.close, sender.sending, toggleLog, logCount, today, topic],
  );
  const place = useMemo(
    () => (
      <>
        <Text style={styles.crumb}>Topics</Text>
        <ThemedChevron size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
        <ScreenTitle>{topic.title}</ScreenTitle>
      </>
    ),
    [topic.title],
  );
  const right = useMemo(
    () => <WideHeaderBarGroups rightContent={tools} barGroups={barGroups} />,
    [barGroups, tools],
  );
  if (onBack) {
    return (
      <BackHeader
        title={isCompact ? "Topics" : topic.title}
        onBack={onBack}
        rightContent={tools}
        barGroups={barGroups}
      />
    );
  }
  return <ScreenHeader left={place} right={right} testID="topic-detail-header" />;
}

function contextLine(topic: Topic, today: number) {
  const project = topic.owner.project;
  const date = topicDate(topic, today);
  return project === "No project" ? date : `${project} · ${date}`;
}
function TopicSummary({ topic, today }: { topic: Topic; today: number }) {
  const isCompact = useIsCompactFormFactor();
  const proposal = pendingProposal(topic);
  const outcome = topic.state === "settled" ? topic.outcomes.at(-1) : undefined;
  const isUrgent = topic.state === "needs_you";
  const isAchieved = outcome !== undefined && outcome.kind !== "dropped";
  const context = contextLine(topic, today);
  const line = topic.line;
  // A failure stands below as its own notice.
  const isFailure = isUrgent && !proposal;
  return (
    <View style={[styles.summary, isCompact && styles.summaryCompact]}>
      <Text
        style={[styles.title, isCompact && styles.titleCompact]}
        accessibilityRole="header"
        selectable
        testID="topic-detail-title"
      >
        {topic.title}
      </Text>
      <TopicPeople topic={topic} />
      {topic.description ? (
        <Text style={styles.line} testID="topic-description" selectable>
          {topic.description}
        </Text>
      ) : null}
      <View style={styles.status}>
        {isUrgent ? <StatusDot tone="warning" slotWidth={STATUS_DOT_SIZE} /> : null}
        <Text
          style={[styles.state, isUrgent && styles.stateUrgent, isAchieved && styles.stateAchieved]}
          testID="topic-detail-state"
        >
          {outcome?.closedBy ??
            (outcome ? OUTCOME_LABELS[outcome.kind] : STATE_LABELS[topic.state])}
        </Text>
        <Text style={styles.context} numberOfLines={1}>
          · {context}
        </Text>
      </View>
      {line && !isFailure ? (
        <Text style={styles.prose} selectable testID="topic-detail-line">
          {line}
        </Text>
      ) : null}
      {outcome?.closedBy && outcome.line !== topic.line ? (
        <Text style={styles.prose} selectable>
          {outcome.line}
        </Text>
      ) : null}
      <FactList facts={topic.facts} />
    </View>
  );
}

function FactList({ facts }: { facts: readonly string[] }) {
  if (facts.length === 0) return null;
  // One fact reads as a sentence; several as a list.
  const isList = facts.length > 1;
  return (
    <View style={styles.facts} testID="topic-facts">
      {facts.map((fact) => (
        <View key={fact} style={styles.fact}>
          {isList ? <Text style={styles.factMark}>•</Text> : null}
          <Text style={[styles.line, styles.factText]} selectable>
            {fact}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The ask with its exact action, or why an agent stopped. */
function TopicAsk({ topic }: { topic: Topic }) {
  const proposal = pendingProposal(topic);
  if (proposal) return <ProposalView key={proposal.id} proposal={proposal} />;
  if (topic.state !== "needs_you") return null;
  return (
    <Alert
      variant="error"
      title="This did not work"
      description={topic.line}
      testID="topic-failure"
    />
  );
}

function ProposalView({ proposal }: { proposal: TopicProposal }) {
  const fade = useTopicFade();
  return (
    <Animated.View entering={fade}>
      <View style={styles.proposal} testID="topic-proposal">
        <View style={styles.recommendation}>
          <Text style={styles.question} selectable>
            {proposal.question}
          </Text>
          <Text style={styles.prose} selectable testID="topic-recommendation">
            {proposal.recommendation}
          </Text>
        </View>
        <ExactAction action={proposal.action} />
      </View>
    </Animated.View>
  );
}

const CONTENT_MAX_WIDTH = 720;
const PROSE_LINE_RATIO = 1.5;
const TITLE_LINE_RATIO = 1.3;

const styles = StyleSheet.create((theme) => {
  const proseText = {
    fontSize: theme.fontSize.content,
    lineHeight: Math.round(theme.fontSize.content * PROSE_LINE_RATIO),
    ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
  };
  return {
    pane: {
      flex: 1,
      minWidth: 0,
      backgroundColor: theme.colors.surface0,
    },
    split: { flexDirection: "row", flex: 1, minHeight: 0 },
    main: { flex: 1, minHeight: 0, minWidth: 0 },
    tools: { alignItems: "center", flexDirection: "row" },
    intro: {
      flexGrow: 0,
      flexShrink: 1,
      minHeight: 0,
      maxHeight: "57%",
      _web: { overscrollBehavior: "contain" },
    },
    logPane: {
      width: 280,
      maxWidth: "39%",
      flexGrow: 0,
      flexShrink: 0,
      borderLeftWidth: theme.borderWidth[1],
      borderLeftColor: theme.colors.border,
    },
    logBody: { padding: theme.spacing[4], gap: theme.spacing[3] },
    crumb: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
    },
    content: {
      width: "100%",
      maxWidth: CONTENT_MAX_WIDTH,
      alignSelf: "center",
      paddingHorizontal: theme.spacing[4],
      paddingTop: theme.spacing[6],
      gap: theme.spacing[4],
    },
    contentCompact: { paddingTop: theme.spacing[3], gap: theme.spacing[3] },
    summaryCompact: { gap: theme.spacing[2], paddingBottom: theme.spacing[4] },
    contentWide: {
      paddingHorizontal: theme.spacing[8],
      paddingTop: theme.spacing[6],
    },
    summary: {
      gap: theme.spacing[1.5],
      paddingBottom: theme.spacing[3],
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    question: {
      fontSize: theme.fontSize.xl,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.foreground,
    },
    status: {
      marginTop: theme.spacing[2],
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
    state: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    stateUrgent: {
      color: theme.colors.statusWarning,
    },
    stateAchieved: {
      color: theme.colors.statusSuccess,
    },
    context: {
      flexShrink: 1,
      minWidth: 0,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    title: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize["3xl"],
      fontWeight: theme.fontWeight.semibold,
      lineHeight: Math.round(theme.fontSize["3xl"] * TITLE_LINE_RATIO),
      ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
    },
    titleCompact: {
      fontSize: theme.fontSize["2xl"],
      lineHeight: Math.round(theme.fontSize["2xl"] * TITLE_LINE_RATIO),
    },
    line: {
      color: theme.colors.foregroundMuted,
      ...proseText,
    },
    prose: {
      color: theme.colors.foreground,
      ...proseText,
    },
    facts: {
      gap: theme.spacing[1.5],
    },
    fact: {
      flexDirection: "row",
      gap: theme.spacing[2],
    },
    factMark: {
      color: theme.colors.foregroundExtraMuted,
      ...proseText,
    },
    factText: {
      flex: 1,
      minWidth: 0,
    },
    proposal: {
      gap: theme.spacing[4],
    },
    recommendation: {
      gap: theme.spacing[1.5],
    },
    reply: {
      gap: theme.spacing[2],
    },
    sectionTitle: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    column: {
      width: "100%",
      maxWidth: CONTENT_MAX_WIDTH,
      alignSelf: "center",
      paddingHorizontal: theme.spacing[4],
    },
    wideColumn: { paddingHorizontal: theme.spacing[8] },
    actionBar: { backgroundColor: theme.colors.surface0, paddingVertical: theme.spacing[3] },
    chatArea: { flex: 1, minHeight: 80, paddingTop: theme.spacing[2] },
    composer: { paddingVertical: theme.spacing[4] },
  };
});
