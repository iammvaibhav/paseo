import { useCallback } from "react";
import { ProviderUsageSettingsSection } from "./settings-section";
import { useProviderUsage, useRefreshOnOpen } from "./use-provider-usage";

/** Settings > host > Usage: every account the host reports, with a Refresh button. */
export function HostPlanUsageSection({ serverId }: { serverId: string }) {
  const usage = useProviderUsage(serverId);
  useRefreshOnOpen(usage);
  const { refresh } = usage;
  const handleRefresh = useCallback(() => {
    void refresh().catch(() => {});
  }, [refresh]);
  return (
    <ProviderUsageSettingsSection serverId={serverId} view={usage.view} onRefresh={handleRefresh} />
  );
}
