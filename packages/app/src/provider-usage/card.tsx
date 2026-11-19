import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useProviderIcon } from "@/components/provider-icons";
import { StatusBadge } from "@/components/ui/status-badge";
import type { Theme } from "@/styles/theme";
import { ProviderUsageBalanceBar } from "./balance-bar";
import { formatAgo } from "./format";
import { ProviderUsageResetCredits } from "./reset-credits";
import type { ProviderUsage } from "./types";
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

function footerText(usage: ProviderUsage, listFetchedAt?: string | null): string | null {
  // Prefer the list-response fetch time. Nested providers (especially OMP) may
  // carry older provider-side timestamps that make the UI look stale on hover.
  const updated = formatAgo(listFetchedAt ?? usage.fetchedAt);
  const parts = [usage.sourceLabel, updated ? `Updated ${updated}` : null].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function ProviderUsageCard({
  usage,
  active = false,
  compact = false,
  listFetchedAt,
  title,
  serverId,
}: {
  usage: ProviderUsage;
  active?: boolean;
  compact?: boolean;
  listFetchedAt?: string | null;
  title?: string;
  /** Host that reported this card; enables card actions such as saved resets. */
  serverId?: string | null;
}) {
  const status = statusText(usage);
  const footer = footerText(usage, listFetchedAt);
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
        <ThemedProviderUsageIcon
          iconKey={usage.groupId ?? usage.providerId}
          size={14}
          uniProps={mutedIconColor}
        />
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

      {footer ? (
        <Text style={styles.footer} numberOfLines={1}>
          {footer}
        </Text>
      ) : null}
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
  alternative: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.sm,
  },
}));
