import { useCallback, type ReactNode } from "react";
import { Text, View } from "react-native";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import MessageSquareText from "lucide-react-native/icons/message-square-text";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE } from "@/styles/theme";
import { ActionSteps, DecisionButtons, SendError } from "./decision";
import {
  agentLabel,
  fitsInCard,
  momentLabel,
  outcomePrefix,
  pendingProposal,
  STATE_LABELS,
} from "./model";
import { openTopic } from "./navigation";
import { useToday } from "./today";
import type { Topic, TopicProposal } from "./types";
import { useTopicSend } from "./use-topic-send";

const ThemedTopic = withUnistyles(MessageSquareText);
const ThemedArrow = withUnistyles(ArrowUpRight);

/**
 * A topic where it is being discussed, in a chat or a side thread: how it stands, the decision it
 * asks for, and what came of it. Everything from agents is drawn as plain text.
 */
export function TopicCard({ topic }: { topic: Topic }) {
  const proposal = pendingProposal(topic);
  const open = useCallback(() => openTopic(topic.id), [topic.id]);
  let content: ReactNode;
  if (proposal) content = <CardAsk key={proposal.id} topic={topic} proposal={proposal} />;
  else if (topic.state === "settled") content = <CardOutcome topic={topic} />;
  else {
    content = (
      <>
        <Text
          style={[styles.heading, topic.state === "needs_you" && styles.failure]}
          selectable
          testID="topic-card-line"
        >
          {topic.line}
        </Text>
        {topic.delivery ? <CardDelivery text={topic.delivery} /> : null}
      </>
    );
  }
  return (
    <View style={styles.card} testID={`topic-card-${topic.id}`}>
      <View style={styles.header}>
        <ThemedTopic size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
        <Text style={styles.name} numberOfLines={1}>
          {topic.title}
        </Text>
        <Text
          style={[
            styles.state,
            topic.state === "needs_you" && styles.stateUrgent,
            topic.state === "settled" && styles.stateSettled,
          ]}
          testID="topic-card-state"
        >
          {`· ${STATE_LABELS[topic.state]}`}
        </Text>
        <View style={styles.gap} />
        <PressHighlight
          onPress={open}
          style={openStyle}
          highlightStyle={styles.openPressed}
          accessibilityRole="link"
          accessibilityLabel={`Open topic ${topic.title}`}
          hitSlop={OPEN_HIT_SLOP}
          testID={`topic-card-open-${topic.id}`}
        >
          <Text style={styles.openLabel}>Open topic</Text>
          <ThemedArrow size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
        </PressHighlight>
      </View>
      {content}
    </View>
  );
}

function openStyle({ hovered = false }: { hovered?: boolean }) {
  return [styles.open, hovered && styles.openPressed];
}

/** The ask with its exact action. An action too long for a card is approved on its page instead. */
function CardAsk({ topic, proposal }: { topic: Topic; proposal: TopicProposal }) {
  const sender = useTopicSend(topic);
  const review = useCallback(() => openTopic(topic.id), [topic.id]);
  const fits = fitsInCard(proposal);
  return (
    <>
      <Text style={styles.heading} selectable testID="topic-card-question">
        {proposal.question}
      </Text>
      {fits ? (
        <>
          <CardAction action={proposal.action} />
          <View style={styles.buttons}>
            <DecisionButtons proposal={proposal} sender={sender} />
          </View>
          <SendError error={sender.error} />
        </>
      ) : (
        <>
          <Text style={styles.detail} selectable>
            {proposal.recommendation}
          </Text>
          <View style={styles.buttons}>
            <Button
              variant="outline"
              onPress={review}
              style={styles.review}
              testID="topic-card-review"
            >
              Review full decision
            </Button>
          </View>
        </>
      )}
    </>
  );
}

function CardAction({ action }: Pick<TopicProposal, "action">) {
  if ("steps" in action) {
    return (
      <View style={styles.steps} testID="topic-card-action">
        <ActionSteps steps={action.steps} />
      </View>
    );
  }
  return (
    <View style={styles.message} testID="topic-card-action">
      <Text style={styles.detail} selectable>
        {action.recipient}
      </Text>
      <View style={styles.quote}>
        <Text style={styles.quoteText} selectable>
          {action.text}
        </Text>
      </View>
    </View>
  );
}

function CardOutcome({ topic }: { topic: Topic }) {
  const today = useToday();
  const outcome = topic.outcomes.at(-1);
  const line = outcome?.line ?? topic.line;
  const when = momentLabel(outcome?.at ?? topic.updatedAt, today);
  return (
    <>
      <Text style={styles.heading} selectable testID="topic-card-outcome">
        {outcome?.closedBy ?? (outcome ? `${outcomePrefix(outcome.kind, line)}${line}` : line)}
      </Text>
      {outcome?.closedBy ? <Text style={styles.detail}>{line}</Text> : null}
      <Text style={styles.meta}>{`${agentLabel(topic.owner)} · ${when}`}</Text>
      {topic.delivery ? <CardDelivery text={topic.delivery} /> : null}
    </>
  );
}

function CardDelivery({ text }: { text: string }) {
  return (
    <Text style={styles.meta} accessibilityLiveRegion="polite" testID="topic-card-delivery">
      {text}
    </Text>
  );
}

const OPEN_HIT_SLOP = { top: 10, bottom: 10, left: 8, right: 8 };
const LINE_RATIO = 1.45;

const styles = StyleSheet.create((theme) => {
  const wrapAnywhere = isWeb ? { overflowWrap: "anywhere" as const } : {};
  const contentLine = Math.round(theme.fontSize.content * LINE_RATIO);
  return {
    card: {
      gap: theme.spacing[2],
      padding: theme.spacing[4],
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.xl,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[1.5],
    },
    name: {
      flexShrink: 1,
      minWidth: 0,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    state: {
      flexShrink: 0,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    stateUrgent: {
      color: theme.colors.statusWarning,
    },
    stateSettled: {
      color: theme.colors.statusSuccess,
    },
    gap: {
      flexGrow: 1,
    },
    // The fill reaches past the label, which stays on the card's trailing rail.
    open: {
      flexDirection: "row",
      alignItems: "center",
      flexShrink: 0,
      gap: theme.spacing[1],
      marginRight: -theme.spacing[1.5],
      paddingHorizontal: theme.spacing[1.5],
      paddingVertical: theme.spacing[0.5],
      borderRadius: theme.borderRadius.md,
    },
    openPressed: {
      backgroundColor: theme.colors.interactionHighlight,
    },
    openLabel: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.sm,
    },
    heading: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.content,
      fontWeight: theme.fontWeight.medium,
      lineHeight: contentLine,
      ...wrapAnywhere,
    },
    failure: {
      color: theme.colors.statusDanger,
    },
    detail: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
      lineHeight: Math.round(theme.fontSize.base * LINE_RATIO),
      ...wrapAnywhere,
    },
    meta: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    message: {
      gap: theme.spacing[2],
    },
    quote: {
      paddingLeft: theme.spacing[4],
      borderLeftWidth: theme.borderWidth[2],
      borderLeftColor: theme.colors.borderAccent,
    },
    quoteText: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.content,
      lineHeight: contentLine,
      ...wrapAnywhere,
    },
    steps: {
      paddingVertical: theme.spacing[1],
    },
    buttons: {
      marginTop: theme.spacing[1],
    },
    review: {
      alignSelf: "flex-start",
    },
  };
});
