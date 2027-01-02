import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { shouldDiscoverPullRequest } from "./activity";
import { useRepositoryPullRequests } from "@/git/repository-pull-requests";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { autoOpenWorkspacePullRequest } from "@/workspace-tabs/open-supporting-view";
/** Workspace discovery remains independent from whether an ordinary PR tab exists. */
export function useWorkspacePullRequestDiscovery(input: {
  workspaceKey: string;
  serverId: string;
  cwd: string | null;
  workspaceActive: boolean;
  isGit: boolean;
  layoutMode: "compact" | "single-pane" | "split-panes";
  explorerOpen: boolean;
}): boolean {
  const settledExplorerActive = useIsMobilePanelActive("file-explorer");
  const enabled = shouldDiscoverPullRequest({
    workspaceActive: input.workspaceActive,
    isGit: input.isGit,
    splitLayout: input.layoutMode === "split-panes",
    explorerActive: input.layoutMode === "compact" ? settledExplorerActive : input.explorerOpen,
  });
  const hasPullRequest = useHasPullRequest({ serverId: input.serverId, cwd: input.cwd, enabled });
  usePullRequestAutoAdd({ workspaceKey: input.workspaceKey, hasPullRequest, enabled });
  return hasPullRequest;
}

/** Whether any repository in this workspace has a pull request for its checked-out branch. */
export function useHasPullRequest(input: {
  serverId: string;
  cwd: string | null;
  enabled: boolean;
}): boolean {
  const { pullRequests } = useRepositoryPullRequests({
    serverId: input.serverId,
    workspaceRoot: input.cwd || "",
    enabled: input.enabled,
  });
  return pullRequests.length > 0;
}

/** Connects desktop PR detection to the persisted layout after hydration. */
export function usePullRequestAutoAdd(input: {
  workspaceKey: string;
  hasPullRequest: boolean;
  enabled: boolean;
}): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!input.enabled || !input.hasPullRequest) {
      return;
    }
    const openPullRequest = () => {
      const splitLayout = useWorkspaceLayoutStore.getState().layoutMode === "split-panes";
      const preferredDestination =
        queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY)?.pullRequestOpenLocation ??
        DEFAULT_APP_SETTINGS.pullRequestOpenLocation;
      const destination = splitLayout ? preferredDestination : "explorer";
      autoOpenWorkspacePullRequest({ workspaceKey: input.workspaceKey, destination });
    };
    if (useWorkspaceLayoutStore.persist.hasHydrated()) {
      openPullRequest();
      return;
    }
    return useWorkspaceLayoutStore.persist.onFinishHydration(openPullRequest);
  }, [input.enabled, input.hasPullRequest, input.workspaceKey, queryClient]);
}
