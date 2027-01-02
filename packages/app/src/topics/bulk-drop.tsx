import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import { SPACING } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import type { TopicSelection } from "./open-list";
import type { Topic } from "./types";
import { useTopics } from "./use-topics";

const EMPTY_SELECTION: TopicSelection = new Map();
const NAMED_IN_CONFIRM = 5;

const countTopics = (count: number) => (count === 1 ? "1 topic" : `${count} topics`);

function confirmMessage(topics: readonly Topic[]): string {
  const names = topics.slice(0, NAMED_IN_CONFIRM).map((topic) => topic.title);
  const rest = topics.length - names.length;
  if (rest > 0) names.push(`and ${rest} more`);
  return `${names.join("\n")}\n\nTheir agents are told to stop. Nothing is approved.`;
}

export interface BulkDrop {
  /** Null while rows open topics. */
  selection: TopicSelection | null;
  /** The picked topics that are still open. */
  picked: readonly Topic[];
  dropping: boolean;
  start(): void;
  stop(): void;
  toggle(topic: Topic): void;
  drop(): void;
}

/**
 * Picks rows and drops them in one batch. A topic that changed after it was picked stays open: the
 * user has not seen what it says now.
 */
export function useBulkDrop(topics: readonly Topic[]): BulkDrop {
  const send = useTopics((state) => state.send);
  const toast = useToast();
  const [selection, setSelection] = useState<TopicSelection | null>(null);
  const [dropping, setDropping] = useState(false);
  const picked = selection
    ? topics.filter((topic) => topic.state !== "settled" && selection.has(topic.id))
    : [];

  const start = useCallback(() => setSelection(EMPTY_SELECTION), []);
  const stop = useCallback(() => setSelection(null), []);
  const toggle = useCallback((topic: Topic) => {
    setSelection((current) => {
      const next = new Map(current);
      if (!next.delete(topic.id)) next.set(topic.id, topic.revision);
      return next;
    });
  }, []);

  const run = async () => {
    if (!selection || picked.length === 0) return;
    const confirmed = await confirmDialog({
      title: `Drop ${countTopics(picked.length)}?`,
      message: confirmMessage(picked),
      confirmLabel: "Drop",
      destructive: true,
    });
    if (!confirmed) return;
    // Agents keep working while the dialog is open, so what is current is read again.
    const current = new Map(useTopics.getState().topics.map((topic) => [topic.id, topic]));
    const items: { id: string; revision: number }[] = [];
    const changed = new Map<string, number>();
    for (const { id } of picked) {
      const topic = current.get(id);
      if (!topic || topic.state === "settled") continue;
      if (topic.revision === selection.get(id)) items.push({ id, revision: topic.revision });
      else changed.set(id, topic.revision);
    }
    if (items.length > 0) {
      setDropping(true);
      try {
        await send({ op: "drop", items });
      } catch (error) {
        toast.error(toErrorMessage(error));
        return;
      } finally {
        setDropping(false);
      }
    }
    // What changed stays picked, now as it stands, for the user to look at and decide again.
    setSelection(changed.size > 0 ? changed : null);
    if (changed.size > 0) {
      toast.show(`${countTopics(changed.size)} changed and stayed open. Check before dropping.`);
    }
  };
  return { selection, picked, dropping, start, stop, toggle, drop: () => void run() };
}

/** Under the list while rows are being picked. */
export function BulkDropBar({ bulk }: { bulk: BulkDrop }) {
  const insets = useSafeAreaInsets();
  const count = bulk.picked.length;
  return (
    <View
      style={[styles.bar, { paddingBottom: insets.bottom + SPACING[3] }]}
      testID="topics-selection-bar"
    >
      <Text style={styles.count} accessibilityLiveRegion="polite">
        {count === 0 ? "Select topics" : `${count} selected`}
      </Text>
      <Button
        variant="outline"
        onPress={bulk.drop}
        disabled={count === 0 || bulk.dropping}
        loading={bulk.dropping}
        testID="topics-drop-selected"
      >
        Drop selected
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingTop: theme.spacing[3],
    paddingHorizontal: theme.spacing[2] + theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  count: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
}));
