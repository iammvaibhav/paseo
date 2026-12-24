import {
  getParentAddressFromLabels,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

type WorkspaceAgent = Pick<Agent, "serverId" | "workspaceId" | "parentAgentId" | "labels">;

export function isWorkspaceRootAgent(
  agent: WorkspaceAgent,
  parentAgent: Pick<Agent, "workspaceId"> | undefined,
): boolean {
  if (!agent.parentAgentId) return true;
  const parentAddress = getParentAddressFromLabels(agent.labels, agent.serverId);
  if (parentAddress && parentAddress.serverId !== agent.serverId) return true;
  const ws = normalizeWorkspaceOpaqueId(agent.workspaceId);
  const parentWs = normalizeWorkspaceOpaqueId(parentAgent?.workspaceId);
  if (!parentWs) {
    // A parent label that names this host means the parent arrives with this host's directory:
    // stay nested until then. A label without a host is how a Mission Control Commander on
    // another host marks its workers; nesting cannot be established, and assuming it hid the
    // agent from its own workspace, so such an agent is a root agent.
    return !agent.labels[PARENT_SERVER_ID_LABEL];
  }
  return Boolean(ws && ws !== parentWs);
}
