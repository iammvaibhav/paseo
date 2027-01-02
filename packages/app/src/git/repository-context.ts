import { useCallback, useMemo } from "react";
import { usePanelStore } from "@/stores/panel-store";
import { resolveSelectedSubmoduleForCheckout } from "@/stores/explorer-submodule-memory";
import { useRepositoriesQuery, type WorkspaceRepository } from "./use-repositories-query";

/** The directory of a repository listed for a workspace; null is the workspace's own. */
export function repositoryCwd(workspaceRoot: string, repositoryPath: string | null): string {
  return repositoryPath ? `${workspaceRoot}/${repositoryPath}` : workspaceRoot;
}

/**
 * Points every Changes, Diff and pull request pane of a workspace at one of its repositories.
 * `repositoryPath` is relative to the workspace directory; null is the workspace's own repository.
 */
export function selectWorkspaceRepository(input: {
  serverId: string;
  workspaceRoot: string;
  repositoryPath: string | null;
}): void {
  usePanelStore.getState().setSelectedSubmoduleForCheckout({
    serverId: input.serverId,
    cwd: input.workspaceRoot,
    submodulePath: input.repositoryPath,
  });
}

export interface RepositoryContext {
  repositories: WorkspaceRepository[];
  hasNestedRepositories: boolean;
  /** Null while the workspace's own repository is selected. */
  repositoryPath: string | null;
  /** The selected repository's directory. */
  cwd: string;
  selectRepository: (repositoryPath: string | null) => void;
  refresh: () => void;
}

/**
 * The repository the user is looking at in a workspace. The selection is remembered per checkout
 * in the panel store, so every pane and the header's Git actions follow the same one.
 */
export function useRepositoryContext({
  serverId,
  workspaceRoot,
  includeChanges,
  enabled,
}: {
  serverId: string;
  workspaceRoot: string;
  includeChanges: boolean;
  enabled: boolean;
}): RepositoryContext {
  const remembered = usePanelStore((state) =>
    resolveSelectedSubmoduleForCheckout({
      serverId,
      cwd: workspaceRoot,
      selectedSubmoduleByCheckout: state.selectedSubmoduleByCheckout,
    }),
  );
  // Branches come from the file system, so this answers long before the changes do.
  const branches = useRepositoriesQuery({
    serverId,
    cwd: workspaceRoot,
    includeChanges: false,
    enabled,
  });
  const changes = useRepositoriesQuery({
    serverId,
    cwd: workspaceRoot,
    includeChanges: true,
    enabled: enabled && includeChanges && branches.repositories.some((entry) => entry.path !== ""),
  });
  const repositories = changes.isResolved ? changes.repositories : branches.repositories;
  // The remembered repository survives until the host proves it is gone; holding it through the
  // first read avoids a root -> nested flip that would load the root's diff and pull request.
  const isGone =
    !branches.isSupported ||
    (branches.isResolved && !branches.repositories.some((entry) => entry.path === remembered));
  const repositoryPath = isGone ? null : remembered;
  const selectRepository = useCallback(
    (next: string | null) =>
      selectWorkspaceRepository({ serverId, workspaceRoot, repositoryPath: next }),
    [serverId, workspaceRoot],
  );
  const { refetch } = changes;
  const refresh = useCallback(() => void refetch?.(), [refetch]);
  return useMemo(
    () => ({
      repositories,
      hasNestedRepositories: repositories.some((entry) => entry.path !== ""),
      repositoryPath,
      cwd: repositoryCwd(workspaceRoot, repositoryPath),
      selectRepository,
      refresh,
    }),
    [refresh, repositories, repositoryPath, selectRepository, workspaceRoot],
  );
}
