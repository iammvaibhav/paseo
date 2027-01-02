import type { WorkspaceDescriptor } from "@/stores/session-store";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { ExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import { prepareWorkspaceTab, type PrepareWorkspaceTabDeps } from "@/utils/prepare-workspace-tab";
import type { OpenWorkspaceTabInput } from "@/stores/workspace-layout-store";
import type { WorkspaceTabPlacement } from "@/stores/workspace-layout-actions";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";

export interface NavigateToWorkspaceInput {
  serverId: string;
  workspaceId: string;
  target?: WorkspaceTabTarget;
  surface?: "sidebar";
  pin?: boolean;
  placement?: WorkspaceTabPlacement;
  asTab?: boolean;
  explorerView?: ExplorerSidebarView;
}

export interface NavigateToWorkspaceDeps extends PrepareWorkspaceTabDeps {
  getSessionWorkspaces: (serverId: string) => Map<string, WorkspaceDescriptor> | null | undefined;
  isWorkspaceLayoutHydrated: () => boolean;
  deferOpenTab: (input: OpenWorkspaceTabInput & { explorerView?: ExplorerSidebarView }) => null;
  navigateToRoute: (route: string) => void;
  revealTab: (
    workspaceKey: string,
    tabId: string | null,
    options?: { explorerView?: ExplorerSidebarView },
  ) => void;
  revealWorkspace: (workspaceKey: string, surface?: "sidebar") => void;
  /** Fills a workspace visited for the first time, so its screen mounts once, with its chat. */
  openFirstVisitTabs: (workspace: WorkspaceRef) => void;
  clearSettingsSidebarReturn?: () => void;
  beforeNavigate?: () => void;
}

export interface NavigateToLastWorkspaceDeps extends NavigateToWorkspaceDeps {
  getLastWorkspaceSelection: () => ActiveWorkspaceSelection | null;
}

export function navigateToWorkspace(
  input: NavigateToWorkspaceInput,
  deps: NavigateToWorkspaceDeps,
): string {
  deps.beforeNavigate?.();
  if (input.surface !== "sidebar") {
    deps.clearSettingsSidebarReturn?.();
  }
  const workspaces = deps.getSessionWorkspaces(input.serverId);
  const resolvedWorkspaceId = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: input.workspaceId,
  });
  const shouldDeferOpen = !resolvedWorkspaceId || !deps.isWorkspaceLayoutHydrated();
  const openTab: NavigateToWorkspaceDeps["openTab"] = (request) => {
    if (shouldDeferOpen) return deps.deferOpenTab({ ...request, explorerView: input.explorerView });
    const tabId = deps.openTab(request);
    deps.revealTab(request.workspaceKey, tabId, { explorerView: input.explorerView });
    return tabId;
  };
  if (input.target) {
    prepareWorkspaceTab({ ...input, target: input.target }, { openTab });
  } else {
    deps.revealWorkspace(
      `${input.serverId}:${resolvedWorkspaceId ?? input.workspaceId}`,
      input.surface,
    );
    const workspace = parseWorkspaceRef(input);
    if (workspace && !shouldDeferOpen) deps.openFirstVisitTabs(workspace);
  }

  const route = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  deps.navigateToRoute(route);
  return route;
}

export interface NavigateToWorkspaceTabInput {
  serverId: string;
  workspaceId: string;
  workspaceKey: string;
  tabId: string;
}

/**
 * Shows one exact, existing tab, switching workspace when needed. Unlike
 * `navigateToWorkspace` it never picks a tab for the user (no attention agent),
 * which is what tab history needs to land on the tab it recorded.
 */
export function navigateToWorkspaceTab(
  input: NavigateToWorkspaceTabInput,
  deps: Pick<NavigateToWorkspaceDeps, "revealTab" | "navigateToRoute">,
): string {
  deps.revealTab(input.workspaceKey, input.tabId);
  const route = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  deps.navigateToRoute(route);
  return route;
}

export function navigateToLastWorkspace(deps: NavigateToLastWorkspaceDeps): boolean {
  const selection = deps.getLastWorkspaceSelection();
  if (!selection) {
    return false;
  }
  navigateToWorkspace(selection, deps);
  return true;
}
