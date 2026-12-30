import type { WorkspaceRepository } from "@getpaseo/protocol/messages";
import { useQueryClient } from "@tanstack/react-query";
import { useHostQueries } from "@/data/host-query";
import { workspaceRepositoriesQueryKey } from "@/git/query-keys";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";

export type { WorkspaceRepository } from "@getpaseo/protocol/messages";

const NO_REPOSITORIES: WorkspaceRepository[] = [];
const BRANCHES_REFRESH_MS = 60_000;
const CHANGES_REFRESH_MS = 30_000;

interface UseRepositoriesQueryOptions {
  serverId: string;
  /** The workspace directory. */
  cwd: string;
  /**
   * Also reads which repositories have changes. The host runs Git for that, though only in
   * repositories that moved since the last read; leave it out where branches are enough.
   */
  includeChanges: boolean;
  enabled: boolean;
}

/** The workspace's own repository (path "") and every repository nested in it. */
export function useRepositoriesQuery({
  serverId,
  cwd,
  includeChanges,
  enabled,
}: UseRepositoriesQueryOptions) {
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  // COMPAT(nestedRepositories): added after v0.21.5, remove gate after 2027-12-23.
  const isSupported = useHostFeature(serverId, "nestedRepositories");
  const refreshMs = includeChanges ? CHANGES_REFRESH_MS : BRANCHES_REFRESH_MS;

  const queryClient = useQueryClient();
  const queryKey = workspaceRepositoriesQueryKey(serverId, cwd, includeChanges);
  const observe =
    isSupported && Boolean(cwd) && (enabled || queryClient.getQueryState(queryKey) !== undefined);
  const [query] = useHostQueries<WorkspaceRepository[]>(
    observe
      ? [
          {
            serverId,
            dataShape: "value",
            queryKey,
            read: async (hostClient) =>
              hostClient
                ? await hostClient.listCheckoutRepositories(cwd, { includeChanges })
                : NO_REPOSITORIES,
            enabled: Boolean(client) && isConnected && isSupported && Boolean(cwd) && enabled,
            staleTimeMs: refreshMs,
            refetchInterval: refreshMs,
            refetchOnReconnect: true,
            refetchOnWindowFocus: false,
          },
        ]
      : [],
  );

  return {
    repositories: query?.data ?? NO_REPOSITORIES,
    /** False until the host answered once, so a remembered repository is not dropped early. */
    isResolved: query?.data !== undefined,
    isSupported,
    refetch: query?.refetch,
  };
}
