import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useHostQuery } from "@/data/host-query";
import {
  resolveAgentRoute,
  type AgentRouteLookup,
  type AgentRouteResolution,
} from "@/navigation/agent-route-resolution";
import { AgentRouteResolutionView } from "@/navigation/agent-route-resolution-view";
import { useActiveRefusalHost } from "@/hosts/host-refusal-sheet-state";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { unarchiveAgent } from "@/hooks/use-unarchive-agent";
import { useWorkspaceLayoutStoreHydrated } from "@/stores/workspace-layout-store";
import { useSessionStore } from "@/stores/session-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { getHostRuntimeStore, useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import { hostSupportsFeature } from "@/runtime/host-features";
import { useViewedAgent } from "@/timeline/use-viewed-agent";
import { afterPaintScheduler } from "@/utils/after-paint-scheduler";
import { buildHostRootRoute, buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { toErrorMessage } from "@/utils/error-messages";
import { readPendingAgentOpen, releasePendingAgentOpen } from "@/utils/navigate-to-agent";
import {
  resolveHistoryRestore,
  type HistoryRestore,
} from "@/workspace/open-agent-from-history/resolve";

export default function HostAgentReadyRoute() {
  const params = useLocalSearchParams<{ serverId?: string; agentId?: string }>();
  const serverId = typeof params.serverId === "string" ? params.serverId : "";
  const agentId = typeof params.agentId === "string" ? params.agentId : "";
  return (
    <HostRouteBootstrapBoundary>
      <HostAgentReadyRouteContent
        key={`${serverId}:${agentId}`}
        serverId={serverId}
        agentId={agentId}
      />
    </HostRouteBootstrapBoundary>
  );
}

function useAgentLookup(serverId: string, agentId: string, enabled: boolean) {
  const query = useHostQuery({
    serverId,
    queryKey: ["agentRouteResolution", serverId, agentId],
    read: (client) => client.fetchAgent({ agentId }),
    enabled,
    retry: false,
    dataShape: "value",
    staleTimeMs: 0,
  });
  useEffect(() => {
    if (enabled && query.isSuccess && !query.isFetching && query.data?.agent.workspaceId) {
      getHostRuntimeStore().acceptFetchedAgent(serverId, query.data);
    }
  }, [enabled, query.data, query.isFetching, query.isSuccess, serverId]);
  let lookup: AgentRouteLookup = { kind: "fetching" };
  if (!enabled) lookup = { kind: "idle" };
  else if (!query.isFetching && query.isError)
    lookup = { kind: "failed", error: toErrorMessage(query.error) };
  else if (!query.isFetching && query.isSuccess && !query.data?.agent.workspaceId) {
    lookup = { kind: "found", workspaceId: null };
  }
  return { lookup, refetch: query.refetch };
}

async function restoreHistoryTarget(serverId: string, agentId: string, kind: HistoryRestore) {
  if (kind === "agent") {
    // Share the archive callout's reconciliation, including an unarchive already in flight.
    if (!(await unarchiveAgent({ serverId, agentId }))) {
      await getHostRuntimeStore().whenAgentArchiveSettled(serverId, agentId);
    }
    return;
  }
  // The reconciler already sees this agent as active. Only its workspace needs restoration.
  const session = useSessionStore.getState().sessions[serverId];
  if (hostSupportsFeature(session?.serverInfo, "unarchiveAgent")) {
    await session?.client?.unarchiveAgent(agentId, { timeout: 150_000 });
  }
}

// A retry can spend most of its time in "connecting". Keep the failure and the
// retry action visible until the host actually reconnects.
function useAgentConnection(serverId: string) {
  const runtime = useHostRuntimeSnapshot(serverId);
  const status = runtime?.connectionStatus ?? "connecting";
  const connecting = status === "connecting" || status === "idle";
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    if (!connecting) {
      setUnreachable(status !== "online");
      return;
    }
    const timer = setTimeout(() => setUnreachable(true), 5000);
    return () => clearTimeout(timer);
  }, [connecting, status]);
  return { runtime, connectionStatus: connecting && unreachable ? ("error" as const) : status };
}
function useRouteTarget(serverId: string, agentId: string, focused: boolean) {
  const [request] = useState(() => readPendingAgentOpen(serverId, agentId));
  useLayoutEffect(() => releasePendingAgentOpen(request), [request]);
  const { runtime, connectionStatus } = useAgentConnection(serverId);
  const agent = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  });
  const workspaceId = agent?.workspaceId ?? null;
  const needsLookup = focused && Boolean(serverId && agentId && !workspaceId);
  useEffect(() => {
    if (!needsLookup) return;
    void getHostRuntimeStore()
      .prepareAgentRoute(serverId, agentId)
      .catch(() => undefined);
  }, [agentId, needsLookup, serverId]);
  const { lookup, refetch } = useAgentLookup(serverId, agentId, needsLookup);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const hasWorkspace = useWorkspaceExists(serverId, workspaceId);
  const hasHydratedLayout = useWorkspaceLayoutStoreHydrated();
  useDirectoryDemand(focused ? serverId : null);
  const resolution = resolveAgentRoute({
    hasHydratedWorkspaces,
    hasHydratedLayout,
    serverId,
    agentId,
    cachedWorkspaceId: connectionStatus === "online" ? workspaceId : null,
    connectionStatus,
    lookup,
  });
  const restore = resolveHistoryRestore({
    fromHistory: Boolean(request?.fromHistory),
    agent,
    hasWorkspace,
    hasHydratedWorkspaces,
  });
  const viewerId = useId();
  // Start the bounded tail before workspace mounting or worktree restoration. AgentEmbed
  // and the destination pane share this observation with the route.
  useViewedAgent({
    sourceId: `agent-route:${viewerId}`,
    serverId,
    agentId: focused && workspaceId ? agentId : null,
  });
  return {
    request,
    runtime,
    resolution,
    restore,
    refetch,
    title: agent?.title ?? agent?.name ?? request?.title,
  };
}

function useHistoryRestore(
  serverId: string,
  agentId: string,
  restore: HistoryRestore | null,
  enabled: boolean,
) {
  const [restoration, setRestoration] = useState<"idle" | "running" | "done">("idle");
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const restoring = useRef(false);
  const showChat = restoration === "running" || (restoration === "idle" && restore !== null);
  useEffect(() => {
    if (!enabled || !restore || restoration !== "idle" || restoreError || restoring.current) return;
    restoring.current = true;
    setRestoration("running");
    void restoreHistoryTarget(serverId, agentId, restore).then(
      () => setRestoration("done"),
      (error) => {
        restoring.current = false;
        setRestoreError(toErrorMessage(error));
        setRestoration("idle");
      },
    );
  }, [agentId, enabled, restore, restoration, restoreError, serverId]);
  return { showChat, restoreError, setRestoreError, restoredFromHistory: restoration === "done" };
}

function visibleState(
  resolution: Exclude<AgentRouteResolution, { kind: "invalid" }>,
  error: string | null,
) {
  if (error) return { kind: "lookupError" as const, error };
  if (resolution.kind === "resolved") return { kind: "fetchingAgent" as const };
  return resolution;
}

function HostAgentReadyRouteContent({ serverId, agentId }: { serverId: string; agentId: string }) {
  const router = useRouter();
  const focused = useIsFocused();
  const hosts = useHosts();
  const hostName = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const { request, runtime, resolution, restore, refetch, title } = useRouteTarget(
    serverId,
    agentId,
    focused,
  );
  const { showChat, restoreError, setRestoreError, restoredFromHistory } = useHistoryRestore(
    serverId,
    agentId,
    restore,
    focused && runtime?.connectionStatus === "online",
  );
  const handled = useRef(false);
  const readyWorkspace =
    resolution.kind === "resolved" && !showChat ? resolution.workspaceId : null;
  useEffect(() => {
    if (!focused || handled.current) return;
    if (resolution.kind === "invalid") {
      router.replace("/" as Href);
      return;
    }
    if (!readyWorkspace || restoreError) return;
    return afterPaintScheduler.schedule(() => {
      handled.current = true;
      navigateToWorkspace({
        serverId,
        workspaceId: readyWorkspace,
        target: { kind: "agent", agentId },
        pin: !request || restoredFromHistory || request.pin,
        asTab: request?.showWatches || request?.asTab,
        explorerView: request?.showWatches ? { kind: "watches", agentId } : undefined,
      });
    });
  }, [
    agentId,
    focused,
    readyWorkspace,
    request,
    resolution.kind,
    restoreError,
    restoredFromHistory,
    router,
    serverId,
  ]);

  useActiveRefusalHost(serverId, focused && resolution.kind === "waitingForHost");
  const handleRetry = useCallback(() => {
    if (restoreError) setRestoreError(null);
    else if (resolution.kind === "lookupError") void refetch();
    else void getHostRuntimeStore().runProbeCycleNow(serverId, { clearRefusals: true });
  }, [refetch, resolution.kind, restoreError, serverId, setRestoreError]);
  const handleManageHost = useCallback(() => {
    router.push(buildSettingsHostSectionRoute(serverId, "connection"));
  }, [router, serverId]);
  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(serverId ? buildHostRootRoute(serverId) : ("/" as Href));
  }, [router, serverId]);

  if (!focused || resolution.kind === "invalid") return null;
  return (
    <AgentRouteResolutionView
      serverId={serverId}
      agentId={agentId}
      title={title}
      showChat={showChat}
      resolution={visibleState(resolution, restoreError)}
      hostName={hostName}
      lastHostError={runtime?.lastError ?? null}
      helloRejection={runtime?.helloRejection ?? null}
      onRetry={handleRetry}
      onManageHost={handleManageHost}
      onBack={handleBack}
    />
  );
}
