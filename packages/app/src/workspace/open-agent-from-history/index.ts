import { navigateToAgent } from "@/utils/navigate-to-agent";

export interface OpenAgentFromHistoryInput {
  serverId: string;
  agentId: string;
  workspaceId?: string | null;
  title?: string | null;
  archived?: boolean;
}

/** Navigation owns the open. Only the focused destination can restore its agent. */
export function openAgentFromHistory({ archived, ...target }: OpenAgentFromHistoryInput): void {
  navigateToAgent({ ...target, fromHistory: true, pin: archived || undefined });
}
