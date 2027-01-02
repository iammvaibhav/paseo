import { useCallback, useMemo, type ComponentType, type ReactNode } from "react";
import { Platform, ScrollView, Text, View, type ScrollViewProps } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import CircleCheck from "lucide-react-native/icons/circle-check";
import MessageCircle from "lucide-react-native/icons/message-circle";
import MessagesSquare from "lucide-react-native/icons/messages-square";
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
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusDot, STATUS_DOT_SIZE } from "@/components/ui/status-dot";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { density } from "@/styles/density";
import { ICON_SIZE, SPACING } from "@/styles/theme";
import type { VerticalBarGroupSpec } from "@/window-layout";
import { DecisionButtons, ExactAction, SendError } from "./decision";
import {
  agentLabel,
  dayLabel,
  linkedDiscussions,
  momentLabel,
  movedGroup,
  OUTCOME_LABELS,
  outcomePrefix,
  pendingProposal,
  sourceKey,
  sourceLabel,
  STATE_LABELS,
  topicDate,
  unlinkedPeople,
} from "./model";
import { useTopicFade } from "./motion";
import { openTopicSource } from "./navigation";
import { ReplyField } from "./reply-field";
import { HeaderMenuTrigger, TopicMenuItems, type TopicRowActions } from "./topic-menu";
import type { Topic, TopicProposal, TopicSource } from "./types";
import { useTopicSend, type TopicSender } from "./use-topic-send";

const ThemedChevron = withUnistyles(ChevronRight);
const ThemedArrow = withUnistyles(ArrowUpRight);
const ThemedChat = withUnistyles(MessageCircle);
const ThemedThread = withUnistyles(MessagesSquare);

// Only wide layouts have an inline reply field.
type DetailScrollViewProps = ScrollViewProps & { bottomOffset?: number };
const DetailScrollView: ComponentType<DetailScrollViewProps> =
  Platform.OS === "android" ? KeyboardAwareScrollView : ScrollView;
const KEYBOARD_PROPS = Platform.select<DetailScrollViewProps>({
  android: { bottomOffset: SPACING[4] },
  ios: { automaticallyAdjustKeyboardInsets: true, keyboardDismissMode: "interactive" },
  default: {},
});
const MENU_WIDTH = 180;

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
  const insets = useSafeAreaInsets();
  const fade = useTopicFade();
  const sender = useTopicSend(topic);
  const contentStyle = useMemo(
    () => ({ paddingBottom: isCompact ? SPACING[3] : insets.bottom + SPACING[8] }),
    [insets.bottom, isCompact],
  );
  const Body = isCompact ? ScrollView : DetailScrollView;
  const proposal = pendingProposal(topic);
  const reply = (
    <View style={styles.reply}>
      {topic.delivery ? (
        <Text style={styles.delivery} accessibilityLiveRegion="polite" testID="topic-delivery">
          {topic.delivery}
        </Text>
      ) : null}
      <SendError error={sender.error} />
      <ReplyField
        topic={topic}
        sending={sender.sending === "message"}
        disabled={sender.sending !== null}
        onSend={sender.message}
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
      />
      <Body
        {...(isCompact ? undefined : KEYBOARD_PROPS)}
        style={isCompact ? styles.scrollCompact : styles.scroll}
        contentContainerStyle={contentStyle}
        keyboardShouldPersistTaps="handled"
        testID="topic-detail-scroll"
      >
        <Animated.View entering={fade}>
          <View style={[styles.content, isCompact ? styles.contentCompact : styles.contentWide]}>
            <TopicSummary topic={topic} today={today} />
            <TopicAsk topic={topic} sender={sender} />
            {isCompact ? null : reply}
            <TopicDiscussions topic={topic} today={today} />
            <TopicHistory topic={topic} today={today} />
          </View>
        </Animated.View>
      </Body>
      {isCompact ? (
        <PhoneReplyDock>
          {proposal ? (
            <DecisionButtons key={proposal.id} proposal={proposal} sender={sender} />
          ) : null}
          {reply}
        </PhoneReplyDock>
      ) : null}
    </View>
  );
}

function DetailHeader({
  topic,
  topics,
  sender,
  onBack,
  actions,
}: Pick<DetailPaneProps, "topic" | "topics" | "onBack" | "actions"> & { sender: TopicSender }) {
  const isCompact = useIsCompactFormFactor();
  const isOpen = topic.state !== "settled";
  const canMoveUp = useMemo(() => movedGroup(topics, topic, -1) !== null, [topic, topics]);
  const canMoveDown = useMemo(() => movedGroup(topics, topic, 1) !== null, [topic, topics]);

  const barGroups = useMemo<readonly VerticalBarGroupSpec<ReactNode>[]>(() => {
    if (!isOpen) return [];
    const menu = (
      <DropdownMenu compactMode="sheet">
        <HeaderMenuTrigger icon="more" label="Topic actions" testID="topic-detail-menu" />
        <DropdownMenuContent side="bottom" align="end" width={MENU_WIDTH} sheetTitle={topic.title}>
          <TopicMenuItems
            topic={topic}
            actions={actions}
            canMoveUp={canMoveUp}
            canMoveDown={canMoveDown}
            showClose={false}
          />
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
  const closeButton = useMemo(
    () =>
      isOpen ? (
        <Button
          variant="ghost"
          size="sm"
          leftIcon={CircleCheck}
          onPress={sender.close}
          disabled={sender.sending !== null}
          loading={sender.sending === "close"}
          testID="topic-close"
        >
          Close topic
        </Button>
      ) : undefined,
    [isOpen, sender.close, sender.sending],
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
    () => <WideHeaderBarGroups rightContent={closeButton} barGroups={barGroups} />,
    [barGroups, closeButton],
  );
  if (onBack) {
    return (
      <BackHeader
        title={isCompact ? "Topics" : topic.title}
        onBack={onBack}
        rightContent={closeButton}
        barGroups={barGroups}
      />
    );
  }
  return <ScreenHeader left={place} right={right} testID="topic-detail-header" />;
}

/** Where the topic stands, its question or name, and the facts that matter. */
function TopicSummary({ topic, today }: { topic: Topic; today: number }) {
  const isCompact = useIsCompactFormFactor();
  const proposal = pendingProposal(topic);
  const outcome = topic.state === "settled" ? topic.outcomes.at(-1) : undefined;
  const isUrgent = topic.state === "needs_you";
  const isAchieved = outcome !== undefined && outcome.kind !== "dropped";
  const context = [topic.owner.project, topicDate(topic, today)].filter(Boolean).join(" · ");
  // The question says what the status line would repeat, unless there are no facts beside it.
  const line = proposal && topic.facts.length > 0 ? null : topic.line;
  // A failure stands below as its own notice.
  const isFailure = isUrgent && !proposal;
  return (
    <View style={[styles.summary, isCompact && styles.summaryCompact]}>
      <View style={styles.status}>
        {isUrgent ? <StatusDot tone="warning" slotWidth={STATUS_DOT_SIZE} /> : null}
        <Text
          style={[styles.state, isUrgent && styles.stateUrgent, isAchieved && styles.stateAchieved]}
          testID="topic-detail-state"
        >
          {outcome ? OUTCOME_LABELS[outcome.kind] : STATE_LABELS[topic.state]}
        </Text>
        <Text style={styles.context} numberOfLines={1}>
          {`· ${context}`}
        </Text>
      </View>
      <Text
        style={[styles.title, isCompact && styles.titleCompact]}
        accessibilityRole="header"
        selectable
        testID="topic-detail-title"
      >
        {proposal ? proposal.question : topic.title}
      </Text>
      {line && !isFailure ? (
        <Text style={styles.line} selectable testID="topic-detail-line">
          {line}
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
function TopicAsk({ topic, sender }: { topic: Topic; sender: TopicSender }) {
  const proposal = pendingProposal(topic);
  if (proposal) return <ProposalView key={proposal.id} proposal={proposal} sender={sender} />;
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

function ProposalView({ proposal, sender }: { proposal: TopicProposal; sender: TopicSender }) {
  const isCompact = useIsCompactFormFactor();
  const fade = useTopicFade();
  return (
    <Animated.View entering={fade}>
      <View style={styles.proposal} testID="topic-proposal">
        <View style={styles.recommendation}>
          <Text style={styles.sectionTitle}>{proposal.asker.name} recommends</Text>
          <Text style={styles.prose} selectable testID="topic-recommendation">
            {proposal.recommendation}
          </Text>
        </View>
        <ExactAction action={proposal.action} />
        {isCompact ? null : <DecisionButtons proposal={proposal} sender={sender} />}
      </View>
    </Animated.View>
  );
}

function TopicDiscussions({ topic, today }: { topic: Topic; today: number }) {
  const sources = linkedDiscussions(topic);
  const others = unlinkedPeople(topic);
  if (sources.length === 0 && others.length === 0) return null;
  return (
    <View style={styles.section} testID="topic-discussions">
      <Text style={styles.sectionTitle} accessibilityRole="header">
        Discussion
      </Text>
      {sources.map((source, index) => (
        <SourceRow
          key={sourceKey(source)}
          topic={topic}
          source={source}
          index={index}
          today={today}
        />
      ))}
      {others.length > 0 ? (
        <Text style={[styles.others, sources.length > 0 && styles.rowBorder]}>
          {`Also on this: ${others.map(agentLabel).join(", ")}`}
        </Text>
      ) : null}
    </View>
  );
}

function SourceRow({
  topic,
  source,
  index,
  today,
}: {
  topic: Topic;
  source: TopicSource;
  index: number;
  today: number;
}) {
  const open = useCallback(() => openTopicSource(source), [source]);
  const label = sourceLabel(topic, source);
  const when = momentLabel(source.at, today);
  const detail = source.threadId ? `Side thread · ${when}` : when;
  const SourceIcon = source.threadId ? ThemedThread : ThemedChat;
  return (
    <View style={index > 0 ? styles.rowBorder : null}>
      <PressHighlight
        style={sourceStyle}
        highlightStyle={styles.sourcePressed}
        onPress={open}
        accessibilityRole="link"
        accessibilityLabel={`Open ${label}, ${detail}`}
        testID={`topic-source-${index}`}
      >
        <SourceIcon size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
        <Text style={styles.sourceLabel} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.sourceDetail} numberOfLines={1}>
          {detail}
        </Text>
        <ThemedArrow size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
      </PressHighlight>
    </View>
  );
}

function sourceStyle({ hovered = false }: { hovered?: boolean }) {
  return [styles.source, hovered && styles.sourceHovered];
}

/** Outcomes of earlier rounds, which stay as they were, and facts a merge brought along. */
function TopicHistory({ topic, today }: { topic: Topic; today: number }) {
  // The last outcome of a settled topic heads the page.
  const earlier = topic.state === "settled" ? topic.outcomes.slice(0, -1) : topic.outcomes;
  const mergedFacts = topic.mergedFacts ?? [];
  return (
    <>
      {earlier.length > 0 ? (
        <View style={styles.section} testID="topic-earlier-decisions">
          <Text style={styles.sectionTitle} accessibilityRole="header">
            Earlier decisions
          </Text>
          {earlier.toReversed().map(({ kind, line, at }, index) => (
            <View
              key={`${at}:${kind}:${line}`}
              style={[styles.earlier, index > 0 && styles.rowBorder]}
            >
              <Text style={[styles.line, styles.factText]} selectable>
                {`${outcomePrefix(kind, line)}${line}`}
              </Text>
              <Text style={styles.sourceDetail}>{dayLabel(at, today)}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {mergedFacts.length > 0 ? (
        <View style={styles.section} testID="topic-merged-facts">
          <Text style={[styles.sectionTitle, styles.factsTitle]} accessibilityRole="header">
            Earlier facts
          </Text>
          <FactList facts={mergedFacts} />
        </View>
      ) : null}
    </>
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
    scrollCompact: { flex: 1, minHeight: 0, _web: { scrollbarWidth: "none" } },
    scroll: {
      flex: 1,
      // A topic that grows past the window must not shift sideways.
      _web: { scrollbarGutter: "stable" },
    },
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
      gap: theme.spacing[6],
    },
    contentCompact: { paddingTop: theme.spacing[3], gap: theme.spacing[4] },
    summaryCompact: { gap: theme.spacing[2], paddingBottom: theme.spacing[4] },
    contentWide: {
      paddingHorizontal: theme.spacing[8],
      paddingTop: theme.spacing[12],
    },
    summary: {
      gap: theme.spacing[3],
      paddingBottom: theme.spacing[6],
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    status: {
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
    delivery: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    section: {
      marginTop: theme.spacing[2],
    },
    sectionTitle: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    factsTitle: {
      marginBottom: theme.spacing[2],
    },
    rowBorder: {
      borderTopWidth: theme.borderWidth[1],
      borderTopColor: theme.colors.border,
    },
    // The fill hangs past the text, which stays on the page's rail with the line above it.
    source: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minHeight: density.rowHeight,
      marginHorizontal: -theme.spacing[3],
      paddingHorizontal: theme.spacing[3],
      paddingVertical: theme.spacing[2],
      borderRadius: theme.borderRadius.lg,
    },
    sourceHovered: {
      backgroundColor: theme.colors.surfaceHover,
    },
    sourcePressed: {
      backgroundColor: theme.colors.surfaceSelected,
    },
    sourceLabel: {
      flex: 1,
      minWidth: 0,
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
    },
    sourceDetail: {
      flexShrink: 0,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    others: {
      paddingVertical: theme.spacing[3],
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    earlier: {
      flexDirection: "row",
      alignItems: "baseline",
      gap: theme.spacing[3],
      paddingVertical: theme.spacing[3],
    },
  };
});
