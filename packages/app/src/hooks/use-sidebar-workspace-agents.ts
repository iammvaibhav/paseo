import { useCallback, useMemo } from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { isHistoryAskAgent } from "@/history-ask";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { deriveSidebarStateBucket, type SidebarStateBucket } from "@/utils/sidebar-agent-state";
import {
  useSidebarWorkspaceAgentsStore,
  type SidebarAgentsSort,
} from "@/stores/sidebar-workspace-agents-store";

export interface SidebarAgentEntry {
  agentId: string;
  /** User-facing title (null when the agent never got one). */
  title: string | null;
  /** Assigned agent name (identity chip); older daemons omit it. */
  name: string | null;
  model: string | null;
  statusBucket: SidebarStateBucket;
  requiresAttention: boolean;
  createdAt: Date;
  lastActivityAt: Date;
}

const EMPTY_SIDEBAR_AGENTS: readonly SidebarAgentEntry[] = [];

function isListedAgent(agent: Agent, agents: ReadonlyMap<string, Agent>): boolean {
  if (agent.archivedAt || isHistoryAskAgent(agent.labels)) return false;
  return isWorkspaceRootAgent(
    agent,
    agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined,
  );
}

// Collapsed rows only need the disclosure affordance. Share one pass per host snapshot
// instead of scanning, projecting and sorting the host for every row on each usage update.
const workspacesWithAgents = new WeakMap<ReadonlyMap<string, Agent>, Set<string>>();

function hasWorkspaceAgents(agents: ReadonlyMap<string, Agent>, workspaceId: string): boolean {
  let ids = workspacesWithAgents.get(agents);
  if (!ids) {
    ids = new Set();
    for (const agent of agents.values()) {
      if (agent.workspaceId && !ids.has(agent.workspaceId) && isListedAgent(agent, agents)) {
        ids.add(agent.workspaceId);
      }
    }
    workspacesWithAgents.set(agents, ids);
  }
  return ids.has(workspaceId);
}

/**
 * The root agents living in a workspace, as sidebar rows. Mirrors the workspace tab strip:
 * root agents only (subagents nest inside their parent), History Ask machinery excluded,
 * archived agents dropped.
 */
export function buildSidebarWorkspaceAgents(
  agents: ReadonlyMap<string, Agent> | undefined,
  workspaceId: string,
): SidebarAgentEntry[] {
  if (!agents || agents.size === 0) {
    return [];
  }
  const entries: SidebarAgentEntry[] = [];
  for (const agent of agents.values()) {
    if (agent.workspaceId !== workspaceId || !isListedAgent(agent, agents)) continue;
    entries.push({
      agentId: agent.id,
      title: agent.title ?? null,
      name: agent.name ?? null,
      model: agent.model ?? null,
      statusBucket: deriveSidebarStateBucket({
        bucket: agent.bucket,
        status: agent.status,
        pendingPermissionCount: agent.pendingPermissions.length,
        attentionReason: agent.attentionReason,
        stoppedBy: agent.stoppedBy,
      }),
      requiresAttention: Boolean(agent.requiresAttention),
      createdAt: agent.createdAt,
      lastActivityAt: agent.lastActivityAt,
    });
  }
  return entries;
}

/** Newest first. Tie-break by id so the order is deterministic when timestamps collide. */
export function sortSidebarWorkspaceAgents(
  agents: readonly SidebarAgentEntry[],
  sort: SidebarAgentsSort,
): readonly SidebarAgentEntry[] {
  if (agents.length <= 1) {
    return agents;
  }
  const key = sort === "created" ? "createdAt" : "lastActivityAt";
  const sorted = [...agents];
  sorted.sort((left, right) => {
    const delta = right[key].getTime() - left[key].getTime();
    if (delta !== 0) {
      return delta;
    }
    return left.agentId.localeCompare(right.agentId);
  });
  return sorted;
}

export function useSidebarWorkspaceAgents(input: {
  serverId: string;
  workspaceId: string;
  workspaceKey: string;
}): {
  sortedAgents: readonly SidebarAgentEntry[];
  hasAgents: boolean;
  expanded: boolean;
  toggleExpanded: () => void;
  agentsSort: SidebarAgentsSort;
  setAgentsSort: (sort: SidebarAgentsSort) => void;
} {
  const { serverId, workspaceId, workspaceKey } = input;
  const expanded = useSidebarWorkspaceAgentsStore((s) => s.expandedWorkspaceKeys.has(workspaceKey));
  const selection = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      const agents = state.sessions[serverId]?.agents;
      if (!agents) return false;
      return expanded ? agents : hasWorkspaceAgents(agents, workspaceId);
    },
    Object.is,
  );
  const agentsSort = useSidebarWorkspaceAgentsStore((s) => s.agentsSort);
  const sortedAgents = useMemo(
    () =>
      typeof selection === "boolean"
        ? EMPTY_SIDEBAR_AGENTS
        : sortSidebarWorkspaceAgents(
            buildSidebarWorkspaceAgents(selection, workspaceId),
            agentsSort,
          ),
    [selection, workspaceId, agentsSort],
  );
  const toggleWorkspaceExpanded = useSidebarWorkspaceAgentsStore((s) => s.toggleWorkspaceExpanded);
  const toggleExpanded = useCallback(
    () => toggleWorkspaceExpanded(workspaceKey),
    [toggleWorkspaceExpanded, workspaceKey],
  );
  const setAgentsSort = useSidebarWorkspaceAgentsStore((s) => s.setAgentsSort);

  return {
    sortedAgents,
    hasAgents: typeof selection === "boolean" ? selection : sortedAgents.length > 0,
    expanded,
    toggleExpanded,
    agentsSort,
    setAgentsSort,
  };
}
