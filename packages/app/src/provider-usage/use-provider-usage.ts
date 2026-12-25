import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { providerUsagePushRoute } from "@/data/push-router";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { providerUsageCopy } from "./copy";
import { forceProviderUsageRefresh } from "./force-refresh";
import { providerUsageQueryKey } from "./query-key";
import type { ProviderUsageView } from "./types";

export const PROVIDER_USAGE_STALE_TIME_MS = 5 * 60 * 1000;

/** Whether the host is connected and can answer `useProviderUsage`. */
export function useHostReportsPlanUsage(serverId: string): boolean {
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerUsageList === true,
  );
  return isConnected && isSupported;
}

const OPEN_REFRESH_AFTER_MS = 60 * 1000;

/**
 * Asks for fresher numbers once when a usage view opens. Numbers from the last minute are left
 * alone: the context window details open on hover, and the providers rate-limit their usage
 * endpoints.
 */
export function useRefreshOnOpen({
  view,
  refresh,
}: {
  view: ProviderUsageView;
  refresh: () => Promise<void>;
}): void {
  const checkedRef = useRef(false);
  const fetchedAt = view.kind === "ready" ? view.payload.fetchedAt : null;
  useEffect(() => {
    if (checkedRef.current || !fetchedAt) return;
    checkedRef.current = true;
    if (Date.now() - Date.parse(fetchedAt) > OPEN_REFRESH_AFTER_MS) void refresh().catch(() => {});
  }, [fetchedAt, refresh]);
}

export function useProviderUsage(serverId: string | null | undefined): {
  view: ProviderUsageView;
  refresh: () => Promise<void>;
  canFetch: boolean;
  isRefreshing: boolean;
} {
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId ?? "");
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const supportsProviderUsage = useSessionStore(
    (state) => state.sessions[serverId ?? ""]?.serverInfo?.features?.providerUsageList === true,
  );
  // COMPAT(providerUsageEventSubscription): added 2026-09-30, remove gate after 2027-03-30.
  const supportsProviderUsagePush = useSessionStore(
    (state) =>
      state.sessions[serverId ?? ""]?.serverInfo?.features?.providerUsageEventSubscription === true,
  );
  const queryKey = useMemo(() => providerUsageQueryKey(serverId), [serverId]);
  const canFetch = Boolean(serverId && client && isConnected && supportsProviderUsage);

  const queryFn = useCallback(async () => {
    if (!client) {
      throw new Error(providerUsageCopy.clientUnavailable);
    }
    // COMPAT(fastProviderUsage): stale-while-revalidate. Render the cached
    // snapshot instantly; the daemon revalidates stale providers in the
    // background and streams per-provider pushes. Explicit refreshes still
    // force the daemon past its cache.
    return client.listProviderUsage({});
  }, [client]);

  // Not hover-gated: the cache is warm before a popover opens, so a freshly created
  // agent tab renders plan usage on the first hover instead of a loading line.
  // The daemon refreshes usage on its own schedule; the push route folds those
  // pushes into this cache entry so open popovers update without a round trip.
  const query = useQuery({
    queryKey,
    queryFn,
    enabled: canFetch,
    meta: providerUsagePushRoute({
      enabled: canFetch && supportsProviderUsagePush,
      serverId: serverId ?? "",
    }),
    staleTime: PROVIDER_USAGE_STALE_TIME_MS,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });

  const [isForcing, setIsForcing] = useState(false);
  const refresh = useCallback(async () => {
    if (!canFetch || !client) return;
    setIsForcing(true);
    try {
      await forceProviderUsageRefresh({ queryClient, queryKey, client });
    } finally {
      setIsForcing(false);
    }
  }, [canFetch, client, queryClient, queryKey]);

  const view = useMemo<ProviderUsageView>(() => {
    if (!serverId || !client || !isConnected) {
      return { kind: "error", message: providerUsageCopy.hostUnavailable };
    }
    if (!supportsProviderUsage) {
      return { kind: "error", message: providerUsageCopy.hostUpgradeRequired };
    }
    if (query.data) {
      return {
        kind: "ready",
        payload: query.data,
        isRefreshing:
          query.isFetching || isForcing || query.data.providers.some((usage) => usage.refreshing),
      };
    }
    if (query.isError) {
      return {
        kind: "error",
        message: query.error instanceof Error ? query.error.message : String(query.error),
      };
    }
    return { kind: "loading" };
  }, [
    client,
    isConnected,
    query.data,
    query.error,
    query.isError,
    query.isFetching,
    isForcing,
    serverId,
    supportsProviderUsage,
  ]);

  return { view, refresh, canFetch, isRefreshing: query.isFetching || isForcing };
}
