import { router, type Href } from "expo-router";
import { create } from "zustand";
import {
  navigateToWorkspace,
  registerBeforeNavigateToWorkspaceListener,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { getCurrentRouteLocation } from "@/navigation/workspace-route-navigation";
import { afterPaintScheduler } from "@/utils/after-paint-scheduler";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { resolveNavigateToAgent, type NavigateToAgentInput } from "./resolve";

export type { NavigateToAgentInput } from "./resolve";

// Only an in-app press can carry History's restore intent, never a shareable URL.
export const useOpeningAgent = create<{ target: NavigateToAgentInput | null }>(() => ({
  target: null,
}));

export function readPendingAgentOpen(serverId: string, agentId: string) {
  const { target } = useOpeningAgent.getState();
  return target?.serverId === serverId && target.agentId === agentId ? target : null;
}

export function releasePendingAgentOpen(request: NavigateToAgentInput | null) {
  if (request && useOpeningAgent.getState().target === request)
    useOpeningAgent.setState({ target: null });
}

/** Paint the destination header before mounting a whole workspace. A later selection wins. */
function openAfterPaint(target: NavigateToAgentInput, open: () => void) {
  if (readPendingAgentOpen(target.serverId, target.agentId)) return;
  const source = getCurrentRouteLocation().pathname;
  useOpeningAgent.setState({ target });
  const stop = registerBeforeNavigateToWorkspaceListener(() => releasePendingAgentOpen(target));
  afterPaintScheduler.schedule(() => {
    stop();
    if (useOpeningAgent.getState().target !== target) return;
    if (getCurrentRouteLocation().pathname !== source) {
      releasePendingAgentOpen(target);
      return;
    }
    open();
    // A guarded navigation can be vetoed, in which case no destination mounts.
    afterPaintScheduler.schedule(() => releasePendingAgentOpen(target));
  });
}

export function navigateToAgent(input: NavigateToAgentInput): string {
  const { serverId, agentId } = input;
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  const current = getCurrentRouteLocation().activeWorkspace;
  const sameWorkspace =
    current?.serverId === serverId && current.workspaceId === agent?.workspaceId;
  const target = { ...input, title: agent?.title ?? agent?.name ?? input.title };
  return resolveNavigateToAgent(input, {
    readAgentNavTarget: () => ({
      agentWorkspaceId: agent?.workspaceId,
      needsAgentRoute:
        !agent ||
        (!session?.client?.isConnected && !session?.agentStreamTail.has(agentId)) ||
        (input.fromHistory &&
          Boolean(
            agent.archivedAt || !agent.workspaceId || !session?.workspaces.has(agent.workspaceId),
          )),
    }),
    navigateToHostAgent: (route) => {
      if (getCurrentRouteLocation().pathname !== route)
        openAfterPaint(target, () => router.navigate(route as Href));
    },
    navigateToWorkspace: (workspace) => {
      if (sameWorkspace) return navigateToWorkspace(workspace);
      openAfterPaint(target, () => navigateToWorkspace(workspace));
      return buildHostWorkspaceRoute(serverId, workspace.workspaceId);
    },
  });
}
