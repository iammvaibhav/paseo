import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentWatch, AgentWatches } from "@getpaseo/protocol/agent-watches";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { describeWatchTime, deviceTimeZone, differsFromDevice } from "./watch-time";

/** The sources worth a word: a reminder's times speak for themselves. */
const SOURCE_NAMES = ["gmail", "whatsapp", "slack"] as const;

/** "Tomorrow 9:00 AM", "Today 3:40 PM", "Mon, Oct 26 9:00 AM" in the device's time zone. */
export function useFormatWatchTime(): (at: string) => string {
  const { t } = useTranslation();
  return useCallback(
    (at: string) => {
      const when = describeWatchTime(new Date(at), new Date(), deviceTimeZone());
      return t(`watches.when.${when.day}`, { date: when.date, time: when.time });
    },
    [t],
  );
}

/** "Today 3:40 PM", else the day alone: enough for when a watch began or ends. */
function useFormatWatchDay(): (at: string) => string {
  const formatTime = useFormatWatchTime();
  return (at: string) => {
    const when = describeWatchTime(new Date(at), new Date(), deviceTimeZone());
    return when.day === "other" ? when.date : formatTime(at);
  };
}

/** Agent snapshots are ordered by next run, then watches with no clock. */
export function WatchSummary({ watches }: { watches: AgentWatches }) {
  const { t } = useTranslation();
  const formatWhen = useFormatWatchTime();
  const first = watches.items[0];
  const remaining = watches.items.length - 1;
  const when = first.nextAt ? formatWhen(first.nextAt) : null;
  const more = remaining > 0 ? t("watches.more", { count: remaining }) : null;
  return (
    <View style={styles.text}>
      <Text style={styles.label} numberOfLines={2}>
        {t(when ? "watches.next" : "watches.waiting", { label: first.label })}
      </Text>
      {when || more ? (
        <Text style={styles.meta}>{[when, more].filter(Boolean).join(" · ")}</Text>
      ) : null}
    </View>
  );
}

interface AgentWatchDetailsProps {
  serverId: string;
  agentId: string;
  watches: AgentWatches;
  showTitle: boolean;
}

/** The composer's watch list, in a hover card or a sheet. */
export function AgentWatchDetails({
  serverId,
  agentId,
  watches,
  showTitle,
}: AgentWatchDetailsProps) {
  const { t } = useTranslation();
  const formatWhen = useFormatWatchTime();
  return (
    <View style={styles.list} testID="agent-watch-details">
      {showTitle ? <Text style={styles.title}>{t("watches.title")}</Text> : null}
      {watches.items.map((watch) => (
        <WatchEntry key={watch.id} serverId={serverId} agentId={agentId} watch={watch} />
      ))}
      {watches.staleSince ? (
        <Text style={styles.meta} testID="agent-watch-stale">
          {t("watches.stale", { when: formatWhen(watches.staleSince) })}
        </Text>
      ) : null}
    </View>
  );
}

/** Why it is broken in red, or what went wrong last while it is still being tried again. */
function WatchTrouble({ watch }: { watch: AgentWatch }) {
  const { t } = useTranslation();
  if (watch.problem) {
    return (
      <Text style={styles.problem} testID={`agent-watch-problem-${watch.id}`}>
        {watch.problem}
      </Text>
    );
  }
  if (!watch.lastError) return null;
  return (
    <Text style={styles.meta} numberOfLines={3} testID={`agent-watch-error-${watch.id}`}>
      {t("watches.lastError", { error: watch.lastError })}
    </Text>
  );
}

export function WatchEntry({
  serverId,
  agentId,
  watch,
  owner,
}: {
  serverId: string;
  agentId: string;
  watch: AgentWatch;
  owner?: string;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const formatWhen = useFormatWatchTime();
  const formatDay = useFormatWatchDay();
  const [isStopping, setIsStopping] = useState(false);
  const lastRun = useTimeAgo(watch.lastRunAt ? new Date(watch.lastRunAt) : null);
  const isTimed = watch.kind === "time";

  const stop = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: t("watches.confirm.title"),
      // A workflow of its own may do more than wake the agent, such as a nightly backup.
      message: t(
        watch.id.startsWith("flow:")
          ? "watches.confirm.workflowMessage"
          : "watches.confirm.message",
        { label: watch.label },
      ),
      confirmLabel: t("watches.confirm.action"),
      destructive: true,
    });
    if (!confirmed) return;
    setIsStopping(true);
    try {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const stopped = await client.cancelAgentWatch(agentId, watch.id);
      toast.show(t(stopped ? "watches.toast.cancelled" : "watches.toast.gone"));
    } catch (error) {
      toast.error(
        t("watches.toast.cancelFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setIsStopping(false);
    }
  }, [agentId, serverId, t, toast, watch.id, watch.label]);
  const handleStop = useCallback(() => void stop(), [stop]);

  const sourceName = SOURCE_NAMES.find((name) => name === watch.source);
  const deadline = watch.deadlineAt
    ? t("watches.deadline", { when: formatWhen(watch.deadlineAt) })
    : null;
  let next = watch.nextAt ? formatWhen(watch.nextAt) : null;
  if (next && !isTimed) next = t("watches.checks", { when: next });
  let frequency = watch.frequency ?? (isTimed && next ? t("watches.once") : null);
  // The frequency names a clock time of the watch's own zone.
  const zone = watch.frequency && watch.timeZone;
  if (zone && differsFromDevice(zone, new Date())) {
    const timeZone = zone.split("/").at(-1)!.replaceAll("_", " ");
    frequency = t("watches.inZone", { frequency, timeZone });
  }
  const schedule = [
    sourceName ? t(`watches.source.${sourceName}`) : null,
    next,
    frequency,
    deadline,
  ];
  const history = [
    // A reminder is about its next time; for a watch on something, how long it has waited matters.
    !isTimed && watch.createdAt ? t("watches.since", { when: formatDay(watch.createdAt) }) : null,
    lastRun ? t(isTimed ? "watches.lastWoke" : "watches.lastChecked", { ago: lastRun }) : null,
    watch.endsAt ? t("watches.ends", { when: formatDay(watch.endsAt) }) : null,
  ];

  return (
    <View style={styles.entry} testID={`agent-watch-${watch.id}`}>
      <View style={styles.text}>
        {owner ? <Text style={styles.meta}>{owner}</Text> : null}
        <Text style={styles.label} numberOfLines={3}>
          {watch.label}
        </Text>
        <WatchTrouble watch={watch} />
        {[schedule, history].map((parts, index) => {
          const line = parts.filter(Boolean).join(" · ");
          return line ? (
            <Text key={index === 0 ? "schedule" : "history"} style={styles.meta}>
              {line}
            </Text>
          ) : null;
        })}
      </View>
      <Button
        variant="ghost"
        size="sm"
        onPress={handleStop}
        disabled={isStopping}
        accessibilityLabel={t("watches.cancelNamed", { label: watch.label })}
        testID={`agent-watch-stop-${watch.id}`}
      >
        {t("watches.cancel")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: {
    gap: theme.spacing[3],
  },
  title: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  entry: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  text: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  meta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  problem: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
}));
