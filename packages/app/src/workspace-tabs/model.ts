import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { WorkspaceFileTabTarget } from "@/workspace/file-open";
import { parseWorkspaceRef, workspaceRefFromKey } from "@/workspace/ref";

export interface WorkspaceDraftTabSetup {
  provider: AgentProvider;
  cwd: string;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown>;
  systemPrompt?: string | null;
}

/**
 * Set when a draft tab was opened by "fork chat into a new tab": submitting the
 * draft forks `sourceAgentId` at this boundary instead of creating a new agent.
 * All boundary fields absent means "fork everything up to now".
 */
export interface WorkspaceDraftForkSource {
  sourceAgentId: string;
  boundaryCursor?: { epoch: string; seq: number };
  boundaryMessageId?: string;
}

export interface WorkspaceWorkingDiffTabTarget {
  kind: "working_diff";
  focusPath?: string;
  focusRequestId?: number;
}

export type PluginWorkspaceTabTarget =
  | {
      kind: "plugin";
      pluginId: string;
      panelId: string;
      context: "workspace";
      params?: Record<string, string | number>;
      identityKey?: string;
    }
  | {
      kind: "plugin";
      pluginId: string;
      panelId: string;
      context: "agent";
      agentId: string;
      params?: Record<string, string | number>;
      identityKey?: string;
    };

export type WorkspaceTabTarget =
  | { kind: "new_tab" }
  | {
      kind: "draft";
      draftId: string;
      setup?: WorkspaceDraftTabSetup;
      forkSource?: WorkspaceDraftForkSource;
    }
  | { kind: "agent"; agentId: string }
  | { kind: "provider_subagent"; parentAgentId: string; subagentId: string }
  | { kind: "terminal"; terminalId: string }
  | { kind: "browser"; browserId: string }
  | { kind: "changes_tree" }
  | { kind: "files" }
  | { kind: "fleet_browser" }
  | { kind: "watches"; agentId: string }
  | { kind: "pull_request" }
  | WorkspaceFileTabTarget
  | WorkspaceWorkingDiffTabTarget
  | PluginWorkspaceTabTarget
  | { kind: "setup"; workspaceId: string }
  | {
      kind: "commit_diff";
      sha: string;
      /** The nested repository the commit is in; absent for the workspace's own. */
      repositoryPath?: string;
    };

export interface WorkspaceTab {
  tabId: string;
  target: WorkspaceTabTarget;
  createdAt: number;
  state?: JsonValue;
}

export function buildWorkspaceTabPersistenceKey(input: {
  serverId: string;
  workspaceId: string;
}): string | null {
  return parseWorkspaceRef(input)?.key ?? null;
}

/** The inverse of {@link buildWorkspaceTabPersistenceKey}. Server ids contain no colon. */
export function parseWorkspaceTabPersistenceKey(
  workspaceKey: string,
): { serverId: string; workspaceId: string } | null {
  const ref = workspaceRefFromKey(workspaceKey);
  return ref ? { serverId: ref.serverId, workspaceId: ref.workspaceId } : null;
}
