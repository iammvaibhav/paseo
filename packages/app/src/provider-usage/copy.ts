// User-facing copy for the provider-usage surfaces, centralized so localization
// is a single-file change. INTEGRATION: move these into the i18n resources
// (a `providerUsage` namespace across all locales) and swap to `t(...)` at the
// call sites once the feature is wired to data. Kept inline for now because the
// surfaces are not yet mounted and the locale files are being edited elsewhere.
export const providerUsageCopy = {
  title: "Plan usage",
  refresh: "Refresh",
  refreshing: "Refreshing...",
  card: {
    updated: (ago: string) => `Updated ${ago}`,
    refreshing: "Refreshing…",
    stale: "Stale",
    checksPaused: (time: string) => `Usage checks paused until ${time}`,
    notRefreshing: "not refreshing",
    refreshFailed: (error: string) => `Couldn't refresh: ${error}`,
    retrying: (inLabel: string) => `retrying ${inLabel}`,
  },
  loading: "Loading usage...",
  empty: "No usage data",
  errorTitle: "Unable to load usage",
  hostUnavailable: "Connect to this host to see provider usage",
  hostUpgradeRequired: "Update the host to see provider usage",
  clientUnavailable: "Host connection is not ready",
  retry: "Try again",
  tooltipLoading: "Loading plan usage…",
  resets: {
    kinds: {
      fable: {
        label: "Fable reset",
        action: "Reset Fable-only limits",
        description:
          "Refills your Fable allowance and your 5-hour limit. The rest of your weekly limit stays as it is.",
      },
      full: {
        label: "Full reset",
        action: "Reset limits",
        description: "Refills your 5-hour and weekly limits.",
      },
      session: {
        label: "5-hour reset",
        action: "Reset 5-hour limit",
        description: "Refills your 5-hour limit.",
      },
      weekly: {
        label: "Weekly reset",
        action: "Reset weekly limit",
        description: "Refills your weekly limit.",
      },
    },
    otherKind: { label: "Saved reset", action: "Use reset", description: "Refills your limits." },
    available: (count: number) => `${count} available`,
    // Claude only spends its next reset in line (next_grant_id); any other grant is refused.
    notNextInLine: (nextLabel: string) =>
      `Claude spends resets in order: use the ${nextLabel.toLowerCase()} first`,
    notUsableYet: "Claude isn't offering this reset right now",
    hostUpgradeRequired: "Update the host to use resets",
    confirmTitle: (action: string) => `${action}?`,
    confirmMessage: (input: {
      description: string;
      label: string;
      count: number;
      account: string;
    }) =>
      `${input.description}\n\nThis uses 1 of ${input.count} saved ${input.label.toLowerCase()}${input.count === 1 ? "" : "s"} on ${input.account}. It can't be undone.`,
    confirmAction: "Reset",
    cancel: "Cancel",
    succeeded: "Limits reset",
    failed: "The reset didn't go through",
  },
} as const;
