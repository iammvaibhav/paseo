import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import { canForkForThread } from "@getpaseo/protocol/doc-threads/forks";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";

/**
 * Why a message to this agent cannot go to a fork; null when it can. `feature` is what the host
 * needs for it: a new thread can start with a fork on older hosts than one can go to a fork later.
 */
export function useForkRefusal(
  serverId: string,
  agentId: string | undefined,
  feature: "chatThreads" | "threadsToForks",
): string | null {
  const { t } = useTranslation();
  const isSupported = useHostFeature(serverId, feature);
  const { isArchived, provider } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const agent = agentId
        ? (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))
        : undefined;
      return { provider: agent?.provider, isArchived: Boolean(agent?.archivedAt) };
    }),
  );
  if (isArchived) return t("threads.forkArchived");
  // The host knows agents that this app has not loaded, and says so itself.
  if (provider && !canForkForThread(provider)) return t("threads.forkUnsupported");
  return isSupported ? null : t("message.actions.forkUnavailable");
}
