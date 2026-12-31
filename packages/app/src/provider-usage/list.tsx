import { Fragment, lazy, Suspense, useCallback, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { settingsStyles } from "@/styles/settings";
import { ProviderUsageCard } from "./card";
import type { HistoryTarget, ProviderUsage } from "./types";

const HistorySheet = lazy(() => import("./history-sheet"));

export function HistoryOverlay({
  target,
  onClose,
}: {
  target: HistoryTarget | null;
  onClose: () => void;
}) {
  return target ? (
    <Suspense fallback={null}>
      <HistorySheet target={target} onClose={onClose} />
    </Suspense>
  ) : null;
}

function providerGroupKey(usage: ProviderUsage): string {
  const explicitGroup = usage.groupId?.trim();
  if (explicitGroup) return explicitGroup;
  return usage.providerId.split(/[:/#]/, 1)[0] ?? usage.providerId;
}

function groupProviders<T extends ProviderUsage>(providers: T[]): { usage: T; group: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const usage of providers) {
    const key = providerGroupKey(usage);
    const group = groups.get(key);
    if (group) group.push(usage);
    else groups.set(key, [usage]);
  }
  const result: { usage: T; group: T[] }[] = [];
  for (const group of groups.values()) {
    for (const usage of group) {
      result.push({ usage, group });
    }
  }
  return result;
}

export function ProviderUsageList<T extends ProviderUsage>({
  providers,
  listFetchedAt,
  titleForUsage,
  serverIdForUsage,
  summarizeRefresh,
  onHistory,
}: {
  onHistory?: (target: HistoryTarget) => void;
  providers: T[];
  listFetchedAt?: string | null;
  titleForUsage?: (usage: T) => string;
  /** Host that reported each card; cards with a host get actions such as saved resets. */
  serverIdForUsage?: (usage: T) => string;
  /** The sidebar reports refresh problems once for the whole fleet. */
  summarizeRefresh?: boolean;
}) {
  const [history, setHistory] = useState<HistoryTarget | null>(null);
  const closeHistory = useCallback(() => setHistory(null), []);
  const groupedProviders = groupProviders(providers);
  return (
    <View style={settingsStyles.card}>
      {groupedProviders.map(({ usage, group }, index) => (
        <Fragment key={`${usage.providerId}:${usage.accountEmail ?? ""}`}>
          {index > 0 ? <View style={styles.divider} /> : null}
          <ProviderUsageCard
            usage={usage}
            onHistory={onHistory ?? setHistory}
            active={usage.active === true && group.length > 1}
            listFetchedAt={listFetchedAt}
            title={titleForUsage?.(usage)}
            serverId={serverIdForUsage?.(usage)}
            summarizeRefresh={summarizeRefresh}
          />
        </Fragment>
      ))}
      <HistoryOverlay target={history} onClose={closeHistory} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  divider: {
    height: 1,
    backgroundColor: theme.colors.border,
  },
}));
