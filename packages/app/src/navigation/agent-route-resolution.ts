import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

export type AgentRouteLookup =
  | { kind: "idle" }
  | { kind: "fetching" }
  | { kind: "found"; workspaceId: string | null | undefined }
  | { kind: "failed"; error: string };

export type AgentRouteResolution =
  | { kind: "invalid" }
  | { kind: "resolved"; workspaceId: string }
  | {
      kind: "waitingForHost";
      connectionStatus: Exclude<HostRuntimeConnectionStatus, "online">;
    }
  | { kind: "fetchingAgent" }
  | { kind: "notFound" }
  | { kind: "lookupError"; error: string };

export function resolveAgentRoute(input: {
  serverId: string;
  agentId: string;
  cachedWorkspaceId: string | null | undefined;
  connectionStatus: HostRuntimeConnectionStatus;
  lookup: AgentRouteLookup;
  hasHydratedWorkspaces: boolean;
  hasHydratedLayout: boolean;
}): AgentRouteResolution {
  if (!input.serverId || !input.agentId) {
    return { kind: "invalid" };
  }

  const hydrationPending = !input.hasHydratedWorkspaces || !input.hasHydratedLayout;

  const cachedWorkspaceId = normalizeWorkspaceOpaqueId(input.cachedWorkspaceId);
  if (cachedWorkspaceId && !hydrationPending) {
    return { kind: "resolved", workspaceId: cachedWorkspaceId };
  }

  if (input.connectionStatus !== "online") {
    return { kind: "waitingForHost", connectionStatus: input.connectionStatus };
  }

  if (input.lookup.kind === "found") {
    const fetchedWorkspaceId = normalizeWorkspaceOpaqueId(input.lookup.workspaceId);
    if (!fetchedWorkspaceId) return { kind: "notFound" };
    if (!hydrationPending) return { kind: "resolved", workspaceId: fetchedWorkspaceId };
  }

  if (input.lookup.kind === "failed") {
    return { kind: "lookupError", error: input.lookup.error };
  }

  return { kind: "fetchingAgent" };
}
