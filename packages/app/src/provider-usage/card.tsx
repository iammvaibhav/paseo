import { useCallback, useEffect, useMemo, useReducer } from "react";
import { subscribeToRelativeTimeTick } from "@/utils/relative-time-ticker";
import History from "lucide-react-native/icons/rotate-ccw-clock";
import { Button } from "@/components/ui/button";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useProviderIcon } from "@/components/provider-icons";
import { StatusBadge } from "@/components/ui/status-badge";
import type { Theme } from "@/styles/theme";
import { ProviderUsageBalanceBar } from "./balance-bar";
import { providerUsageCopy } from "./copy";
import { formatAgo, formatIn } from "./format";
import { ProviderUsageResetCredits } from "./reset-credits";
import type { HistoryTarget, ProviderUsage } from "./types";
import { ProviderUsageWindowBar } from "./window-bar";

interface ProviderUsageIconProps {
  iconKey: string;
  size: number;
  color?: string;
}

function ProviderUsageIcon({ iconKey, size, color = "" }: ProviderUsageIconProps) {
  const Icon = useProviderIcon(iconKey);
  return <Icon size={size} color={color} />;
}

const ThemedProviderUsageIcon = withUnistyles(ProviderUsageIcon);

const mutedIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function statusText(usage: ProviderUsage): string | null {
  if (usage.status === "available") {
    // COMPAT(fastProviderUsage): headroom tone from the daemon (or the local
    // headroom hook) surfaces here; the bar tones below stay per-window.
    if (usage.headroomTone === "exhausted") {
      return usage.resetCountdown ? `Exhausted · ${usage.resetCountdown}` : "Exhausted";
    }
    if (usage.headroomTone === "low") {
      return usage.headroomPercent != null
        ? `Running low · ${Math.round(usage.headroomPercent)}% left`
        : "Running low";
    }
    if (usage.headroomTone === "checking") return "Checking…";
    return null;
  }
  return usage.status === "error" ? "Error" : "Unavailable";
}

// A quiet account can go hours without a new model response.
const STALE_USAGE_MS = 15 * 60_000;

function readingState(usage: ProviderUsage, claude: boolean, stale: boolean) {
  const copy = providerUsageCopy.card;
  if (claude && stale) return copy.stale;
  if (usage.refreshing) return copy.refreshing;
  return stale && !usage.refreshError ? copy.notRefreshing : null;
}

function visibleHold(usage: ProviderUsage, now: number) {
  if (!usage.checkAvailableAt) return null;
  const until = new Date(usage.checkAvailableAt);
  if (!(until.getTime() > now)) return null;
  if (
    usage.status !== "available" ||
    !usage.fetchedAt ||
    !(now - Date.parse(usage.fetchedAt) <= STALE_USAGE_MS)
  )
    return until;
  let session = false;
  let weekly = false;
  for (const window of usage.windows) {
    if (window.usedPct == null && window.remainingPct == null) continue;
    if (window.id === "anthropic:5h" || window.id === "five_hour") session = true;
    if (window.id === "anthropic:7d" || window.id === "weekly") weekly = true;
  }
  return session && weekly ? null : until;
}

function UsageFooter({
  usage,
  listFetchedAt,
}: {
  usage: ProviderUsage;
  listFetchedAt?: string | null;
}) {
  // The card's own time wins: it is when the numbers were last fetched successfully, which
  // can be hours before the list response that carried it.
  const [, tick] = useReducer((value: number) => value + 1, 0);
  useEffect(() => subscribeToRelativeTimeTick("minute", tick), []);
  const claude = usage.groupId === "omp-claude" || usage.providerId === "claude";
  const fetchedAt = usage.status === "available" ? (usage.fetchedAt ?? listFetchedAt) : null;
  const hold = visibleHold(usage, Date.now());
  const updated = formatAgo(fetchedAt);
  const fetchedAtMs = fetchedAt ? Date.parse(fetchedAt) : Number.NaN;
  const stale = Number.isFinite(fetchedAtMs) && Date.now() - fetchedAtMs > STALE_USAGE_MS;
  const copy = providerUsageCopy.card;
  const state = readingState(usage, claude, stale);
  const parts = [usage.sourceLabel, updated ? copy.updated(updated) : null, state].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return (
    <>
      {hold ? (
        <Text style={styles.footer} testID="provider-usage-check-hold">
          {copy.checksPaused(hold.toLocaleTimeString())}
        </Text>
      ) : null}
      {!claude || stale ? <RefreshFailure usage={usage} onDemand={claude} /> : null}
      {parts.length > 0 ? (
        <Text
          style={stale && !usage.refreshing ? styles.footerStale : styles.footer}
          numberOfLines={1}
          testID="provider-usage-card-footer"
        >
          {parts.join(" · ")}
        </Text>
      ) : null}
    </>
  );
}

/** Why the numbers above are old, and when the host tries again on its own. */
function RefreshFailure({ usage, onDemand }: { usage: ProviderUsage; onDemand: boolean }) {
  if (!usage.refreshError || usage.refreshing) return null;
  const copy = providerUsageCopy.card;
  const retryIn = onDemand ? null : formatIn(usage.nextRefreshAt);
  const text = [copy.refreshFailed(usage.refreshError), retryIn ? copy.retrying(retryIn) : null]
    .filter((part): part is string => part !== null)
    .join(" · ");
  return (
    <Text style={styles.refreshError} numberOfLines={3} testID="provider-usage-card-refresh-error">
      {text}
    </Text>
  );
}

function CardHistory({
  usage,
  serverId,
  onHistory,
}: {
  usage: ProviderUsage;
  serverId?: string | null;
  onHistory?: (target: HistoryTarget) => void;
}) {
  const { historyId } = usage;
  const open = useCallback(() => {
    if (serverId && historyId) onHistory?.({ serverId, historyId, usage });
  }, [serverId, historyId, usage, onHistory]);
  if (!serverId || !historyId || !onHistory) return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      leftIcon={History}
      testID="plan-history-open"
      accessibilityLabel={`View ${usage.displayName} history`}
      onPress={open}
    />
  );
}

export function ProviderUsageCard({
  usage,
  active = false,
  compact = false,
  listFetchedAt,
  title,
  serverId,
  onHistory,
}: {
  onHistory?: (target: HistoryTarget) => void;
  usage: ProviderUsage;
  active?: boolean;
  compact?: boolean;
  listFetchedAt?: string | null;
  title?: string;
  /** Host that reported this card; enables card actions such as saved resets. */
  serverId?: string | null;
}) {
  const status = statusText(usage);
  const balances = usage.balances ?? [];
  const details = usage.details ?? [];

  const containerStyle = useMemo(
    () => [styles.container, compact ? styles.containerCompact : styles.containerPadded],
    [compact],
  );
  const dotStyle = useMemo(
    () => [
      styles.statusDot,
      usage.status === "available" &&
        (usage.headroomTone === "low" ? styles.statusDotLow : styles.statusDotAvailable),
      (usage.status === "error" || usage.headroomTone === "exhausted") && styles.statusDotError,
    ],
    [usage.status, usage.headroomTone],
  );
  let alternativeHint: string | null = null;
  if (usage.bestAlternativeAccountName && usage.headroomTone !== "ready") {
    alternativeHint = `Try ${usage.bestAlternativeAccountName}`;
  } else if (usage.isBestAlternative === true) {
    alternativeHint = "Best available";
  }

  return (
    <View style={containerStyle}>
      <View style={styles.header}>
        {/* The view keeps its width when a long account address squeezes the row. */}
        <View>
          <ThemedProviderUsageIcon
            iconKey={usage.groupId ?? usage.providerId}
            size={14}
            uniProps={mutedIconColor}
          />
        </View>
        <View style={styles.identity}>
          <Text style={styles.name} numberOfLines={1}>
            {title ?? usage.displayName}
          </Text>
          {usage.accountEmail ? (
            <View style={styles.accountRow}>
              {active ? (
                <View
                  style={styles.activeDot}
                  accessibilityLabel="Currently in use"
                  // @ts-expect-error title attribute on web
                  title="Currently in use"
                />
              ) : null}
              <Text style={styles.accountEmail} numberOfLines={1}>
                {usage.accountEmail}
              </Text>
            </View>
          ) : null}
        </View>
        {usage.planLabel ? <StatusBadge label={usage.planLabel} variant="muted" /> : null}
        <CardHistory usage={usage} serverId={serverId} onHistory={onHistory} />
        <View style={styles.headerSpacer} />
        {status ? (
          <View style={styles.statusRow}>
            <View style={dotStyle} />
            <Text style={styles.statusLabel}>{status}</Text>
          </View>
        ) : null}
      </View>

      {usage.error ? (
        <Text style={styles.error} numberOfLines={3}>
          {usage.error}
        </Text>
      ) : null}

      {usage.windows.length > 0 || balances.length > 0 ? (
        <View style={styles.bars}>
          {usage.windows.map((window) => (
            <ProviderUsageWindowBar key={window.id} window={window} />
          ))}
          {balances.map((balance) => (
            <ProviderUsageBalanceBar key={balance.id} balance={balance} />
          ))}
        </View>
      ) : null}

      <ProviderUsageResetCredits usage={usage} serverId={serverId} />

      {details.length > 0 ? (
        <View style={styles.details}>
          {details.map((detail) => (
            <View key={detail.id} style={styles.detailRow}>
              <Text style={styles.detailLabel} numberOfLines={1}>
                {detail.label}
              </Text>
              <Text style={styles.detailValue} numberOfLines={1}>
                {detail.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {alternativeHint ? (
        <Text style={styles.alternative} numberOfLines={1}>
          {alternativeHint}
        </Text>
      ) : null}

      <UsageFooter usage={usage} listFetchedAt={listFetchedAt} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[3],
  },
  containerPadded: {
    gap: theme.spacing[4],
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  containerCompact: {
    gap: theme.spacing[3],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  name: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  identity: {
    minWidth: 0,
    flexShrink: 1,
    gap: theme.spacing[0.5],
  },
  accountRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  activeDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.colors.statusSuccess,
  },
  accountEmail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.xs,
  },
  headerSpacer: {
    flex: 1,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.colors.foregroundMuted,
  },
  statusDotAvailable: {
    backgroundColor: theme.colors.statusSuccess,
  },
  statusDotLow: {
    backgroundColor: theme.colors.statusWarning,
  },
  statusDotError: {
    backgroundColor: theme.colors.statusDanger,
  },
  statusLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  bars: {
    gap: theme.spacing[3],
  },
  details: {
    gap: theme.spacing[1],
  },
  detailRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  detailLabel: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  detailValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  error: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  footer: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  footerStale: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.sm,
  },
  refreshError: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  alternative: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.sm,
  },
}));
