import { useCallback } from "react";
import { Text } from "react-native";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { isAnswering, isUnanswered } from "@getpaseo/protocol/doc-threads/state";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";

const ThemedChevron = withUnistyles(ChevronRight);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** A minimised thread at its lines: what was asked, and whether there is an answer. */
export function FoldedThread({
  thread,
  onOpen,
}: {
  thread: DocThread;
  onOpen(threadId: string): void;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => onOpen(thread.id), [onOpen, thread.id]);
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={t("threads.open")}
      onPress={open}
      style={styles.row}
      highlightStyle={styles.pressed}
      testID={`file-thread-folded-${thread.id}`}
    >
      <ThemedChevron size={14} uniProps={mutedIcon} />
      <Text style={styles.asked} numberOfLines={1}>
        {thread.messages[0]?.body.replace(/\s+/g, " ").trim()}
      </Text>
      <Text style={styles.state} numberOfLines={1}>{`· ${t(stateLabel(thread))}`}</Text>
    </PressHighlight>
  );
}

function stateLabel(thread: DocThread) {
  if (isAnswering(thread)) return "threads.answering";
  return isUnanswered(thread) ? "threads.notAnswered" : "fileThreads.answered";
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: theme.spacing[1],
    maxWidth: "100%",
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  pressed: { backgroundColor: theme.colors.surface2 },
  asked: { flexShrink: 1, color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  state: { flexShrink: 0, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
