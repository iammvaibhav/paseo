import { useMemo } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { usePrPaneData } from "@/git/pull-request-panel/use-data";
import { useRepositoryContext } from "@/git/repository-context";
import {
  resolveActivePullRequest,
  useRepositoryPullRequests,
} from "@/git/repository-pull-requests";
import { pullRequestDemand } from "./activity";
export { usePrPaneData as usePullRequestData } from "@/git/pull-request-panel/use-data";

/**
 * The pull requests raised from a workspace's repositories, and the details of the one shown: the
 * selected repository's when it has one.
 */
export function useRetainedPullRequestData(
  input: { serverId: string; workspaceRoot: string },
  role: "rail" | "content",
) {
  const active = useRetainedPanelActive();
  const demand = pullRequestDemand(active, role);
  const repository = useRepositoryContext({
    ...input,
    includeChanges: false,
    enabled: demand.enabled && Boolean(input.workspaceRoot),
  });
  const { pullRequests } = useRepositoryPullRequests({ ...input, enabled: demand.enabled });
  const shown = resolveActivePullRequest(pullRequests, repository.repositoryPath);
  const cwd = shown?.cwd ?? input.workspaceRoot;
  const prPane = usePrPaneData({ serverId: input.serverId, cwd, ...demand });
  const { selectRepository } = repository;
  return useMemo(
    () => ({ cwd, prPane, pullRequests, shown, selectRepository }),
    [cwd, prPane, pullRequests, selectRepository, shown],
  );
}
