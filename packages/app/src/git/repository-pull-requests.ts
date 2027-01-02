import { useMemo } from "react";
import { selectPrHintFromStatus, type PrHint } from "@/git/pr-hint";
import { repositoryCwd } from "@/git/repository-context";
import { repositoriesWithOwnBranch } from "@/git/repository-list";
import { useCheckoutPrStatusQueries } from "@/git/use-pr-status-query";
import { useRepositoriesQuery } from "@/git/use-repositories-query";

/** The host pushes pull request changes for the selected repository only; the others are asked. */
const NESTED_REFRESH_MS = 120_000;

export interface RepositoryPullRequest {
  /** Null for the workspace's own repository. */
  repositoryPath: string | null;
  cwd: string;
  branch: string | null;
  title: string;
  hint: PrHint;
}

/**
 * The pull request of every repository in the workspace, each for the branch that repository has
 * checked out. The workspace's own comes first.
 */
export function useRepositoryPullRequests({
  serverId,
  workspaceRoot,
  enabled,
}: {
  serverId: string;
  workspaceRoot: string;
  enabled: boolean;
}): { pullRequests: RepositoryPullRequest[]; isLoading: boolean } {
  const { repositories } = useRepositoriesQuery({
    serverId,
    cwd: workspaceRoot,
    includeChanges: false,
    enabled,
  });
  const checkouts = useMemo(
    () => [
      { repositoryPath: null, branch: null, cwd: workspaceRoot },
      ...repositoriesWithOwnBranch(repositories).map(({ path, branch }) => ({
        repositoryPath: path,
        branch,
        cwd: repositoryCwd(workspaceRoot, path),
        refetchIntervalMs: NESTED_REFRESH_MS,
      })),
    ],
    [repositories, workspaceRoot],
  );
  const results = useCheckoutPrStatusQueries({ serverId, checkouts, enabled });

  const pullRequests = checkouts.flatMap(({ repositoryPath, branch, cwd }, index) => {
    const payload = results[index]?.data;
    const hint = selectPrHintFromStatus(payload?.status, payload?.forge);
    if (!payload?.status || !hint) return [];
    return [
      {
        repositoryPath,
        cwd,
        branch: branch ?? payload.status.headRefName ?? null,
        title: payload.status.title,
        hint,
      },
    ];
  });
  return { pullRequests, isLoading: results.some((result) => result.isLoading) };
}

/** The selected repository's pull request, else the workspace's own, else the first there is. */
export function resolveActivePullRequest(
  pullRequests: readonly RepositoryPullRequest[],
  selectedRepositoryPath: string | null,
): RepositoryPullRequest | null {
  return (
    pullRequests.find((entry) => entry.repositoryPath === selectedRepositoryPath) ??
    pullRequests.find((entry) => entry.repositoryPath === null) ??
    pullRequests[0] ??
    null
  );
}
