import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { NavigateToWorkspaceInput } from "@/stores/navigation-active-workspace-store";

export interface NavigateToAgentInput {
  serverId: string;
  agentId: string;
  // A hint only. A cold target must still be checked on its owning host.
  workspaceId?: string | null;
  pin?: boolean;
  /** Opens the agent with its composer, where a compact layout would show a sheet without one. */
  asTab?: boolean;
  /** Show the agent's watches beside its chat, including after a cold route handoff. */
  showWatches?: boolean;
  /** History opens restore an archived target. An external URL never grants this intent. */
  fromHistory?: boolean;
  title?: string | null;
}

export interface AgentNavTarget {
  agentWorkspaceId: string | null | undefined;
  needsAgentRoute?: boolean;
}

export interface NavigateToAgentDeps {
  readAgentNavTarget: (input: { serverId: string; agentId: string }) => AgentNavTarget;
  navigateToHostAgent: (route: string) => void;
  navigateToWorkspace: (input: NavigateToWorkspaceInput) => string;
}

export function resolveNavigateToAgent(
  input: NavigateToAgentInput,
  deps: NavigateToAgentDeps,
): string {
  const target = deps.readAgentNavTarget({ serverId: input.serverId, agentId: input.agentId });
  const workspaceId = normalizeWorkspaceOpaqueId(target.agentWorkspaceId ?? input.workspaceId);

  if (!workspaceId || target.needsAgentRoute) {
    const route = buildHostAgentDetailRoute(input.serverId, input.agentId);
    deps.navigateToHostAgent(route);
    return route;
  }

  return deps.navigateToWorkspace({
    serverId: input.serverId,
    workspaceId,
    target: { kind: "agent", agentId: input.agentId },
    pin: input.pin,
    asTab: input.showWatches || input.asTab,
    explorerView: input.showWatches ? { kind: "watches", agentId: input.agentId } : undefined,
  });
}
