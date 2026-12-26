import { Fragment, useMemo, type ReactNode } from "react";
import { ScrollView, Text, View, useWindowDimensions } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ProviderUsageCard } from "./card";
import { providerUsageCopy } from "./copy";
import { matchProviderUsage } from "./match-provider-usage";
import type { ProviderUsageView } from "./types";

export { matchProviderUsage } from "./match-provider-usage";

/** The share of the window the cards take before they scroll. */
const CARDS_WINDOW_SHARE = 0.55;

/** Scrolls the cards on wide screens, where the details only grow. The compact sheet scrolls. */
function CardsScroll({ children }: { children: ReactNode }) {
  const isCompact = useIsCompactFormFactor();
  const { height } = useWindowDimensions();
  const style = useMemo(() => ({ maxHeight: height * CARDS_WINDOW_SHARE }), [height]);
  if (isCompact) return children;
  return <ScrollView style={style}>{children}</ScrollView>;
}

// Renders plan usage inside the context window details, which space their children: every
// account of the active model's provider group, or — when no provider can be resolved from
// the agent — every known account, so the details are never empty just because the agent has
// not reported a model yet.
export function ProviderUsageTooltipSection({
  view,
  activeProviderId,
  activeModelId,
}: {
  view: ProviderUsageView;
  activeProviderId: string | null | undefined;
  activeModelId?: string | null;
}) {
  if (view.kind === "loading") {
    return (
      <>
        <View style={styles.divider} />
        <Text style={styles.detail}>{providerUsageCopy.tooltipLoading}</Text>
      </>
    );
  }

  if (view.kind === "error") {
    return (
      <>
        <View style={styles.divider} />
        <Text style={styles.error}>{view.message}</Text>
      </>
    );
  }

  const matched = matchProviderUsage(view.payload.providers, activeProviderId, activeModelId);
  const providers = matched.length > 0 ? matched : view.payload.providers;

  return (
    <>
      <View style={styles.divider} />
      <View style={styles.headingRow} testID="context-window-plan-usage">
        <Text style={styles.heading}>{providerUsageCopy.title}</Text>
        {view.isRefreshing ? (
          <Text style={styles.refreshing}>{providerUsageCopy.refreshing}</Text>
        ) : null}
      </View>
      {providers.length > 0 ? (
        <CardsScroll>
          <View style={styles.list}>
            {providers.map((usage, index) => (
              // A provider group holds several subscriptions, so the provider id alone
              // is not unique across cards.
              <Fragment key={`${usage.providerId}:${usage.accountEmail ?? ""}`}>
                {index > 0 ? <View style={styles.cardDivider} /> : null}
                <ProviderUsageCard
                  usage={usage}
                  active={usage.active === true && providers.length > 1}
                  compact
                  listFetchedAt={view.payload.fetchedAt}
                />
              </Fragment>
            ))}
          </View>
        </CardsScroll>
      ) : (
        <Text style={styles.detail}>{providerUsageCopy.empty}</Text>
      )}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  divider: {
    height: 1,
    // Same token the popover draws its own outline with, so the rule reads as the
    // popover's edge. `border` is invisible here (equals the popover background).
    backgroundColor: theme.colors.borderAccent,
  },
  headingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  heading: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
  },
  refreshing: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.xs,
  },
  list: {
    gap: theme.spacing[3],
  },
  cardDivider: {
    height: 1,
    backgroundColor: theme.colors.border,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  error: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));
