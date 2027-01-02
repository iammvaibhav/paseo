import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import Check from "lucide-react-native/icons/check";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { hasSoftwareKeyboard } from "@/keyboard";
import { density } from "@/styles/density";
import { ICON_SIZE } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { SendError } from "./decision";
import {
  filterTopics,
  mergeTargets,
  NO_FILTERS,
  peopleLine,
  STATE_LABELS,
  toVersion,
} from "./model";
import type { Topic } from "./types";
import { useTopics } from "./use-topics";

const ThemedCheck = withUnistyles(Check);
const MAX_WIDTH = 520;

/**
 * Picks the topic `from` becomes part of. Its discussions and outcomes move along, and links to it
 * keep working. Mount it with the topic's id as its `key`.
 */
export function MergeSheet({
  from,
  topics,
  onClose,
  onMerged,
}: {
  from: Topic;
  topics: readonly Topic[];
  onClose(): void;
  onMerged(into: Topic): void;
}) {
  const send = useTopics((state) => state.send);
  const [query, setQuery] = useState("");
  const [intoId, setIntoId] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = useMemo(() => mergeTargets(topics, from), [from, topics]);
  const shown = useMemo(() => filterTopics(targets, query, NO_FILTERS), [query, targets]);
  const into = shown.find((topic) => topic.id === intoId) ?? null;

  const merge = useCallback(async () => {
    if (!into) return;
    setMerging(true);
    setError(null);
    try {
      await send({ op: "merge", from: toVersion(from), into: toVersion(into) });
      onMerged(into);
    } catch (failure) {
      setError(toErrorMessage(failure));
      setMerging(false);
    }
  }, [from, into, onMerged, send]);
  const press = useCallback(() => void merge(), [merge]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: `Merge “${from.title}” into…`,
      search: {
        onChange: setQuery,
        placeholder: "Search open topics",
        autoFocus: !hasSoftwareKeyboard,
        testID: "topic-merge-search",
      },
    }),
    [from.title],
  );
  const footer = useMemo(
    () => (
      <>
        <Button variant="secondary" onPress={onClose} disabled={merging} style={styles.button}>
          Cancel
        </Button>
        <Button
          variant="default"
          onPress={press}
          disabled={!into}
          loading={merging}
          style={styles.button}
          numberOfLines={1}
          testID="topic-merge-confirm"
        >
          Merge
        </Button>
      </>
    ),
    [into, merging, onClose, press],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onClose}
      dismissible={!merging}
      footer={footer}
      desktopMaxWidth={MAX_WIDTH}
      desktopAnchor="top"
      testID="topic-merge-sheet"
    >
      <SendError error={error} />
      {shown.length === 0 ? (
        <Text style={styles.empty}>
          {targets.length === 0 ? "No other open topic can take this one" : "No topic matches"}
        </Text>
      ) : (
        <View accessibilityRole="radiogroup">
          {shown.map((topic) => (
            <MergeTarget
              key={topic.id}
              topic={topic}
              selected={topic.id === intoId}
              disabled={merging}
              onSelect={setIntoId}
            />
          ))}
        </View>
      )}
    </AdaptiveModalSheet>
  );
}

function MergeTarget({
  topic,
  selected,
  disabled,
  onSelect,
}: {
  topic: Topic;
  selected: boolean;
  disabled: boolean;
  onSelect(topicId: string): void;
}) {
  const press = useCallback(() => onSelect(topic.id), [onSelect, topic.id]);
  const accessibilityState = useMemo(() => ({ checked: selected, disabled }), [disabled, selected]);
  const rowStyle = useCallback(
    ({ hovered = false }: { hovered?: boolean }) => [
      styles.row,
      hovered && styles.rowHovered,
      selected && styles.rowSelected,
    ],
    [selected],
  );
  return (
    <PressHighlight
      style={rowStyle}
      highlightStyle={styles.rowSelected}
      onPress={press}
      disabled={disabled}
      accessibilityRole="radio"
      accessibilityState={accessibilityState}
      aria-checked={selected}
      testID={`topic-merge-target-${topic.id}`}
    >
      <View style={styles.rowText}>
        <Text style={styles.title} numberOfLines={1}>
          {topic.title}
        </Text>
        <Text style={styles.meta} numberOfLines={1}>
          {STATE_LABELS[topic.state]} · {peopleLine(topic)}
        </Text>
      </View>
      <View style={selected ? null : styles.hidden}>
        <ThemedCheck size={ICON_SIZE.md} uniProps={mutedIconColorMapping} />
      </View>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    flex: 1,
  },
  empty: {
    paddingVertical: theme.spacing[6],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  // The fill hangs into the sheet's padding, so the titles stay on its rail.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    minHeight: density.rowHeight,
    marginHorizontal: -theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  rowHovered: {
    backgroundColor: theme.colors.surfaceHover,
  },
  rowSelected: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  meta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  hidden: {
    opacity: 0,
  },
}));
