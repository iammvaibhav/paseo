import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { forceProviderUsageRefresh } from "./force-refresh";

type ListOptions = { forceRefresh?: boolean } | undefined;

function payload(label: string) {
  return {
    requestId: label,
    fetchedAt: "2026-12-17T06:00:00.000Z",
    providers: [
      {
        providerId: "omp-claude",
        displayName: "Claude",
        status: "available" as const,
        planLabel: null,
        windows: [],
        fetchedAt: label,
      },
    ],
  };
}

describe("forceProviderUsageRefresh", () => {
  const unsubscribes: Array<() => void> = [];
  afterEach(() => {
    for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  });

  // Regression: opening Plan usage invalidated the query, which refetched it without force,
  // and fetchQuery then served that fresh cache entry, so `forceRefresh` never left the app.
  it("sends forceRefresh even while an observed query holds fresh data", async () => {
    const queryClient = new QueryClient();
    const queryKey = ["providerUsage", "host-a"];
    const calls: ListOptions[] = [];
    const client = {
      listProviderUsage: async (options?: ListOptions) => {
        calls.push(options);
        return payload(options?.forceRefresh ? "forced" : "plain");
      },
    };
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => client.listProviderUsage({}),
      staleTime: 5 * 60_000,
    });
    unsubscribes.push(observer.subscribe(() => {}));
    await queryClient.fetchQuery({ queryKey, queryFn: () => client.listProviderUsage({}) });
    calls.length = 0;

    await forceProviderUsageRefresh({ queryClient, queryKey, client });

    expect(calls).toEqual([{ forceRefresh: true }]);
    expect(queryClient.getQueryData(queryKey)).toEqual(payload("forced"));
  });
});
