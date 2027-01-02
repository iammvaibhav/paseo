import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

/**
 * Asks the daemon to refresh every provider now and shows its answer. Calls the daemon
 * directly: fetchQuery would answer from the query cache whenever it is younger than
 * staleTime, so the forced request would never be sent. The daemon answers at once with the
 * cards it has, marked `refreshing`, and pushes each provider's fresh cards when its fetch
 * finishes. A plain list still in flight is cancelled so its older answer cannot land on top.
 */
export async function forceProviderUsageRefresh(input: {
  queryClient: QueryClient;
  queryKey: QueryKey;
  client: Pick<DaemonClient, "listProviderUsage">;
}): Promise<void> {
  await input.queryClient.cancelQueries({ queryKey: input.queryKey, exact: true });
  const payload = await input.client.listProviderUsage({ forceRefresh: true });
  input.queryClient.setQueryData(input.queryKey, payload);
}
