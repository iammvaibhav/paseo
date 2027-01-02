import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import Animated, { FadeInRight, ReduceMotion } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { BackHeader } from "@/components/headers/back-header";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useResourceSaver } from "@/hooks/use-resource-saver";
import { useStableEvent } from "@/hooks/use-stable-event";
import { DetailPane, type DetailPaneProps } from "./detail-pane";
import { TopicsNotice } from "./list-states";
import { decisionOrder, nextDecision } from "./review";
import type { TopicChoice } from "./use-topic-send";
import { useTopics } from "./use-topics";
import { useTopicDrafts, useTopicsView } from "./view-state";

const CONFIRM_MS = 700;
const labels = { approve: "Approved", later: "Deferred", drop: "Dropped" };
const slide =
  Platform.OS === "android"
    ? undefined
    : FadeInRight.duration(220).reduceMotion(ReduceMotion.System);

interface Visit {
  id: string;
  title: string;
}
interface Step {
  current: string | null;
  previous: Visit;
  order: string[];
}
type Props = Omit<DetailPaneProps, "review"> & { active: boolean; open(id: string): void };

/** Only a successful button press here can move the reader. A remote update,
 * a chat-card action or an agent withdrawing a question never starts a run. */
export function DecisionRun({ open, active, ...pane }: Props) {
  const { topic, topics, onBack } = pane;
  const [step, setStep] = useState<Step | null>(null);
  const query = useTopicsView((s) => s.query);
  const filters = useTopicsView((s) => s.filters);
  const tab = useTopicsView((s) => s.tab);
  const ids = useMemo(() => decisionOrder(topics, query, filters), [topics, query, filters]);
  const finished = step?.current === null && step.previous.id === topic.id && ids.length === 0;
  const advancing = step?.current === topic.id;
  const back = useCallback(() => {
    if (!step) return;
    setStep(null);
    open(step.previous.id);
  }, [open, step]);
  const advance = useCallback(
    (next: string | null, order: string[]) => {
      setStep({ current: next, order, previous: { id: topic.id, title: topic.title } });
      if (next) open(next);
    },
    [open, topic.id, topic.title],
  );
  if (finished && step)
    return (
      <View style={styles.fill}>
        {onBack ? <BackHeader title="Topics" onBack={onBack} /> : null}
        <TopicsNotice
          title={
            query || filters.host || filters.project
              ? "Nothing needs you in this list"
              : "Nothing needs you"
          }
          action={`Back to ${step.previous.title}`}
          onAction={back}
          testID="topics-review-done"
        />
      </View>
    );
  return (
    <VisitPane
      key={topic.id}
      pane={pane}
      active={active && tab === "open"}
      order={advancing ? step.order : ids}
      previous={advancing ? step.previous : undefined}
      back={back}
      advance={advance}
    />
  );
}

function VisitPane({
  pane,
  active,
  order,
  previous,
  back,
  advance,
}: {
  pane: Omit<DetailPaneProps, "review">;
  active: boolean;
  order: string[];
  previous?: Visit;
  back(): void;
  advance(next: string | null, order: string[]): void;
}) {
  const { topic } = pane;
  const [eligible] = useState(() => topic.state === "needs_you");
  const resourceSaver = useResourceSaver();
  const [confirmed, setConfirmed] = useState<{ choice: TopicChoice; order: string[] } | null>(null);
  const focused = useRef(false);
  const generation = useRef(0);
  const cancel = useCallback(() => {
    generation.current++;
    setConfirmed(null);
  }, []);
  const focus = useCallback(
    (value: boolean) => {
      focused.current = value;
      if (value) cancel();
    },
    [cancel],
  );
  const index = order.indexOf(topic.id);
  const prepare = useCallback(
    (choice: TopicChoice) => {
      if (
        !eligible ||
        !active ||
        index < 0 ||
        focused.current ||
        useTopicDrafts.getState().drafts[topic.id]
      )
        return;
      const token = generation.current;
      return () => {
        if (generation.current === token) setConfirmed({ choice, order });
      };
    },
    [eligible, active, index, topic.id, order],
  );
  useEffect(() => {
    if (!active) cancel();
  }, [active, cancel]);
  const go = useStableEvent((original: string[]) => {
    const { query, filters } = useTopicsView.getState();
    const feed = useTopics.getState();
    if (!feed.error && !focused.current && !useTopicDrafts.getState().drafts[topic.id]) {
      const remaining = decisionOrder(feed.topics, query, filters);
      const next = nextDecision(original, topic.id, remaining);
      if (next !== undefined) {
        const sequence = original.concat(remaining.filter((id) => !original.includes(id)));
        advance(next, sequence);
      }
    }
    setConfirmed(null);
  });
  useEffect(() => {
    if (!confirmed || !active) return;
    const token = generation.current;
    const timer = setTimeout(() => {
      if (generation.current === token) go(confirmed.order);
    }, CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmed, active, go]);
  const slideIntoView = previous && !resourceSaver ? slide : undefined;
  const position =
    eligible && index >= 0 && topic.state === "needs_you" ? `${index + 1} of ${order.length}` : "";
  const review = useMemo(
    () => ({
      prepare,
      focus,
      cancel,
      bar: (
        <DecisionBar
          previous={previous}
          back={back}
          cancel={cancel}
          choice={confirmed?.choice}
          position={position}
        />
      ),
    }),
    [prepare, focus, cancel, previous, back, confirmed, position],
  );
  return (
    <Animated.View entering={slideIntoView} style={FILL}>
      <DetailPane {...pane} review={review} />
    </Animated.View>
  );
}
function DecisionBar({
  previous,
  choice,
  position,
  cancel,
  back,
}: {
  previous?: Visit;
  choice?: TopicChoice;
  position: string;
  cancel(): void;
  back(): void;
}) {
  if (!choice && !previous && !position) return null;
  return (
    <View style={styles.progress} testID="decision-progress">
      <Text style={styles.position} accessibilityLiveRegion="polite">
        {choice ? labels[choice] : position}
      </Text>
      {choice ? (
        <PressHighlight onPress={cancel} accessibilityRole="button">
          <Text style={styles.link}>Stay here</Text>
        </PressHighlight>
      ) : null}
      {!choice && previous ? (
        <PressHighlight
          onPress={back}
          style={styles.back}
          accessibilityRole="button"
          testID="decision-previous"
        >
          <Text style={styles.link} numberOfLines={1}>
            Back to {previous.title}
          </Text>
        </PressHighlight>
      ) : null}
    </View>
  );
}
const FILL = { flex: 1, minHeight: 0, overflow: "hidden" } as const;
const styles = StyleSheet.create((theme) => ({
  fill: { flex: 1, minHeight: 0, overflow: "hidden", backgroundColor: theme.colors.surface0 },
  progress: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    minHeight: 36,
    paddingHorizontal: theme.spacing[4],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  position: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  back: { minWidth: 0, flexShrink: 1 },
  link: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    paddingVertical: theme.spacing[2],
  },
}));
