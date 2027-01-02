import { useCallback } from "react";
import { Text, View } from "react-native";
import Check from "lucide-react-native/icons/check";
import ListOrdered from "lucide-react-native/icons/list-ordered";
import MessageSquareText from "lucide-react-native/icons/message-square-text";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE } from "@/styles/theme";
import type { TopicProposal } from "./types";
import type { TopicSender } from "./use-topic-send";

const ThemedMessage = withUnistyles(MessageSquareText);
const ThemedSteps = withUnistyles(ListOrdered);

/** Steps are fixed text in a fixed order, so their place identifies them. */
export function numberSteps(steps: readonly string[]) {
  return steps.map((text, index) => ({ number: index + 1, text }));
}

/** Exactly what "Go ahead" allows: every word of the message, or every step. Plain text only. */
export function ExactAction({ action }: Pick<TopicProposal, "action">) {
  if ("steps" in action) {
    const count = action.steps.length;
    return (
      <View style={styles.card} testID="topic-action">
        <View style={styles.header}>
          <ThemedSteps size={ICON_SIZE.md} uniProps={mutedIconColorMapping} />
          <Text style={styles.headerTitle}>What will happen</Text>
          <Text style={styles.headerNote}>{count === 1 ? "1 step" : `${count} steps`}</Text>
        </View>
        <View style={styles.body}>
          <ActionSteps steps={action.steps} />
        </View>
      </View>
    );
  }
  return (
    <View style={styles.card} testID="topic-action">
      <View style={styles.header}>
        <ThemedMessage size={ICON_SIZE.md} uniProps={mutedIconColorMapping} />
        <Text style={styles.headerTitle} selectable testID="topic-action-recipient">
          {action.recipient}
        </Text>
        <Text style={styles.headerNote}>Exact text</Text>
      </View>
      <View style={styles.body}>
        <Text style={styles.text} selectable testID="topic-action-text">
          {action.text}
        </Text>
      </View>
    </View>
  );
}

export function ActionSteps({ steps }: { steps: readonly string[] }) {
  return (
    <View style={styles.steps}>
      {numberSteps(steps).map(({ number, text }) => (
        <View key={number} style={styles.step}>
          <Text style={styles.stepNumber}>{number}.</Text>
          <Text style={styles.stepText} selectable>
            {text}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The three answers to an ask. Only the app's user reaches them. */
export function DecisionButtons({
  proposal,
  sender,
}: {
  proposal: TopicProposal;
  sender: TopicSender;
}) {
  const { answer, sending } = sender;
  const compact = useIsCompactFormFactor();
  const buttonStyle = compact ? styles.phoneButton : undefined;
  const approve = useCallback(() => answer(proposal, "approve"), [answer, proposal]);
  const later = useCallback(() => answer(proposal, "later"), [answer, proposal]);
  const drop = useCallback(() => answer(proposal, "drop"), [answer, proposal]);
  const disabled = sending !== null;
  return (
    <View style={styles.buttons}>
      <Button
        variant="default"
        leftIcon={Check}
        style={buttonStyle}
        onPress={approve}
        disabled={disabled}
        loading={sending === "approve"}
        testID="topic-approve"
      >
        Go ahead
      </Button>
      <Button
        variant="outline"
        style={buttonStyle}
        onPress={later}
        disabled={disabled}
        loading={sending === "later"}
        testID="topic-later"
      >
        Not now
      </Button>
      <Button
        variant="ghost"
        style={buttonStyle}
        onPress={drop}
        disabled={disabled}
        loading={sending === "drop"}
        testID="topic-drop"
      >
        Drop
      </Button>
    </View>
  );
}

/** Why the last answer, message or close was refused. */
export function SendError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <Text
      style={styles.error}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      selectable
      testID="topic-send-error"
    >
      {error}
    </Text>
  );
}

const PROSE_LINE_RATIO = 1.5;

const styles = StyleSheet.create((theme) => {
  const prose = {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    lineHeight: Math.round(theme.fontSize.content * PROSE_LINE_RATIO),
    ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
  };
  return {
    card: {
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.borderAccent,
      borderRadius: theme.borderRadius.xl,
      overflow: "hidden",
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      paddingHorizontal: theme.spacing[4],
      paddingVertical: theme.spacing[3],
      backgroundColor: theme.colors.surface1,
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    headerTitle: {
      flex: 1,
      minWidth: 0,
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
    },
    headerNote: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    body: {
      padding: theme.spacing[4],
    },
    text: prose,
    steps: {
      gap: theme.spacing[3],
    },
    step: {
      flexDirection: "row",
      gap: theme.spacing[2],
    },
    stepNumber: {
      minWidth: theme.spacing[4],
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
      // The number shares the first line of its step.
      lineHeight: prose.lineHeight,
    },
    stepText: {
      flex: 1,
      minWidth: 0,
      ...prose,
    },
    phoneButton: { paddingHorizontal: theme.spacing[3], flexGrow: 1 },
    buttons: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: theme.spacing[2],
    },
    error: {
      color: theme.colors.statusDanger,
      fontSize: theme.fontSize.sm,
    },
  };
});
