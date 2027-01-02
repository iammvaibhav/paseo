import { useCallback, useMemo } from "react";
import { useHostQuery } from "@/data/host-query";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  FULL_SHEET_SNAP_POINTS,
  SheetHeaderSubtitle,
} from "@/components/adaptive-modal-sheet";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Button } from "@/components/ui/button";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { formatAgo } from "./format";
import { HistoryView } from "./history-view";
import type { HistoryTarget } from "./types";

const Spinner = withUnistyles(LoadingSpinner, (theme) => ({ color: theme.colors.foregroundMuted }));

export default function HistorySheet({
  target,
  onClose,
}: {
  target: HistoryTarget;
  onClose: () => void;
}) {
  const { serverId, historyId, usage } = target;
  const online = useHostRuntimeIsConnected(serverId);
  const query = useHostQuery({
    serverId,
    dataShape: "value",
    queryKey: ["plan-history", historyId],
    read: (client) => client.getProviderUsageHistory(historyId),
    retry: false,
    staleTimeMs: 0,
    gcTime: 60 * 60_000,
    refetchInterval: ({ state }) => (state.data?.readerTokens === "indexing" ? 10_000 : 5 * 60_000),
    refetchOnWindowFocus: false,
  });
  const failed = !online || query.isError;
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  const updated = query.data ? new Date(query.data.asOf).toISOString() : usage.fetchedAt;
  const account = [usage.accountEmail, usage.planLabel].filter(Boolean).join(" · ");
  const header = useMemo(
    () => ({
      title: `${usage.displayName} · Plan history`,
      subtitle: account ? <SheetHeaderSubtitle text={account} /> : undefined,
    }),
    [usage.displayName, account],
  );
  let content = <Spinner accessibilityLabel="Loading plan history" />;
  if (query.data) content = <HistoryView history={query.data} />;
  else if (failed)
    content = (
      <View style={styles.status}>
        {usage.windows.map((w) =>
          w.usedPct != null ? (
            <Text key={w.id} style={styles.text}>
              {w.label} · {Math.round(w.usedPct)}%
            </Text>
          ) : null,
        )}
      </View>
    );
  return (
    <AdaptiveModalSheet
      visible
      onClose={onClose}
      desktopMaxWidth={720}
      snapPoints={FULL_SHEET_SNAP_POINTS}
      header={header}
      testID="plan-history-sheet"
    >
      {failed ? (
        <View style={styles.status}>
          <Text style={styles.notice}>
            {query.error?.message || "Plan reader offline"}
            {updated ? ` · Last ${query.data ? "snapshot" : "reading"} ${formatAgo(updated)}` : ""}
          </Text>
          <Button
            size="sm"
            variant="outline"
            disabled={!online}
            loading={query.isFetching}
            onPress={retry}
          >
            Retry
          </Button>
        </View>
      ) : null}
      {content}
    </AdaptiveModalSheet>
  );
}
const styles = StyleSheet.create((theme) => ({
  status: { gap: theme.spacing[2], paddingVertical: theme.spacing[3] },
  notice: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
}));
