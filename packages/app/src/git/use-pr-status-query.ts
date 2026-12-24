import {
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { hasPrStatusChanged } from "@/git/checkout-status-cache";
import {
  usePullRequestConnection,
  type PullRequestConnection,
} from "@/git/pull-request-connection";
import { checkoutPrStatusQueryKey, invalidatePrPaneTimelineForCheckout } from "@/git/query-keys";
import { normalizeForge } from "@/git/forge";
import { selectPrHintFromStatus, type PrHint } from "@/git/pr-hint";
import { type CheckoutPrStatusPayload, normalizeCheckoutPrStatusPayload } from "@/git/pr-status";

interface UseCheckoutPrStatusQueryOptions {
  serverId: string;
  cwd: string;
  enabled?: boolean;
}

export type { CheckoutPrStatusPayload } from "@/git/pr-status";
export { selectPrHintFromStatus, type PrHint } from "@/git/pr-hint";

function selectWorkspacePrHint(payload: CheckoutPrStatusPayload): PrHint | null {
  return selectPrHintFromStatus(payload.status, payload.forge);
}

/** One checkout's pull request, shared by every hook that reads it under the same key. */
function checkoutPrStatusQueryOptions({
  serverId,
  cwd,
  client,
  queryClient,
  unavailableMessage,
}: {
  serverId: string;
  cwd: string;
  client: PullRequestConnection["client"];
  queryClient: QueryClient;
  unavailableMessage: string;
}) {
  const queryKey = checkoutPrStatusQueryKey(serverId, cwd);
  return queryOptions({
    queryKey,
    queryFn: async () => {
      if (!client) {
        throw new Error(unavailableMessage);
      }
      const next = normalizeCheckoutPrStatusPayload(await client.checkoutPrStatus(cwd));
      // Pushed updates mark the activity timeline stale themselves. A nested repository is
      // polled instead, so its timeline has to follow the answer.
      const previous = queryClient.getQueryData<CheckoutPrStatusPayload>(queryKey);
      if (previous && hasPrStatusChanged(previous, next)) {
        void invalidatePrPaneTimelineForCheckout(queryClient, { serverId, cwd });
      }
      return next;
    },
    staleTime: Infinity,
    // Refetch on mount only after explicit invalidation (e.g. reconnect) — see
    // useCheckoutStatusQuery for the rationale.
    refetchOnMount: true,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
}

/** Reads several checkouts at once; `refetchIntervalMs` is for one the host does not push. */
export function useCheckoutPrStatusQueries({
  serverId,
  checkouts,
  enabled,
}: {
  serverId: string;
  checkouts: readonly { cwd: string; refetchIntervalMs?: number }[];
  enabled: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { client, isConnected } = usePullRequestConnection(serverId);
  return useQueries({
    queries: checkouts.map(({ cwd, refetchIntervalMs }) => ({
      ...checkoutPrStatusQueryOptions({
        serverId,
        cwd,
        client,
        queryClient,
        unavailableMessage: t("common.errors.daemonClientUnavailable"),
      }),
      enabled: Boolean(client) && isConnected && Boolean(cwd) && enabled,
      refetchInterval: refetchIntervalMs ?? false,
    })),
  });
}

export function useCheckoutPrStatusQuery({
  serverId,
  cwd,
  enabled = true,
}: UseCheckoutPrStatusQueryOptions) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { client, isConnected } = usePullRequestConnection(serverId);

  const query = useQuery({
    ...checkoutPrStatusQueryOptions({
      serverId,
      cwd,
      client,
      queryClient,
      unavailableMessage: t("common.errors.daemonClientUnavailable"),
    }),
    enabled: !!client && isConnected && !!cwd && enabled,
  });

  return {
    status: query.data?.status ?? null,
    githubFeaturesEnabled: query.data?.githubFeaturesEnabled ?? true,
    authState: query.data?.authState,
    forge: normalizeForge(query.data?.forge),
    // Null until a response arrives, so callers that can infer the forge from
    // the remote URL (e.g. web-URL grammar) don't act on the github default.
    resolvedForge: query.data === undefined ? null : normalizeForge(query.data.forge),
    payloadError: query.data?.error ?? null,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
  };
}

export function useWorkspacePrHint({
  serverId,
  cwd,
  enabled = true,
}: UseCheckoutPrStatusQueryOptions): PrHint | null {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { client, isConnected } = usePullRequestConnection(serverId);

  const query = useQuery({
    ...checkoutPrStatusQueryOptions({
      serverId,
      cwd,
      client,
      queryClient,
      unavailableMessage: t("common.errors.daemonClientUnavailable"),
    }),
    enabled: !!client && isConnected && !!cwd && enabled,
    select: selectWorkspacePrHint,
  });

  return query.data ?? null;
}
