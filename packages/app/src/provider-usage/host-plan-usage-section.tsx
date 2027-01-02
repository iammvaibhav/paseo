import { useCallback, useEffect, useRef } from "react";
import { ProviderUsageSettingsSection } from "./settings-section";
import { useProviderUsage } from "./use-provider-usage";

/** Settings > host > Usage: every account the host reports, with a Refresh button. */
export function HostPlanUsageSection({ serverId }: { serverId: string }) {
  const usage = useProviderUsage(serverId);
  const { refresh } = usage;
  const handleRefresh = useCallback(() => {
    void refresh().catch(() => {});
  }, [refresh]);
  // Only the open event, not a later connection or a changed client.
  const openedHost = useRef<string | null>(null);
  useEffect(() => {
    if (openedHost.current === serverId) return;
    openedHost.current = serverId;
    handleRefresh();
  }, [serverId, handleRefresh]);
  return (
    <ProviderUsageSettingsSection serverId={serverId} view={usage.view} onRefresh={handleRefresh} />
  );
}
