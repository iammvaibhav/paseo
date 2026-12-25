import { useSessionStore } from "@/stores/session-store";
import { ProviderUsageTooltipSection } from "./tooltip-section";
import { useProviderUsage, useRefreshOnOpen } from "./use-provider-usage";

/** Plan usage of the accounts that can run the agent's model, for its context window details. */
export function AgentPlanUsage({ serverId, agentId }: { serverId: string; agentId: string }) {
  const usage = useProviderUsage(serverId);
  useRefreshOnOpen(usage);
  const provider = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.provider ?? null,
  );
  const model = useSessionStore((state) => {
    const agent = state.sessions[serverId]?.agents.get(agentId);
    return agent?.runtimeInfo?.model ?? agent?.model ?? null;
  });
  return (
    <ProviderUsageTooltipSection
      view={usage.view}
      activeProviderId={provider}
      activeModelId={model}
    />
  );
}
