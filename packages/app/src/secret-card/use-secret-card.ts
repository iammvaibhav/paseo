import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type {
  SecretCardAccess,
  SecretCardRow,
  SecretCardStatus,
} from "@getpaseo/protocol/secret-card/rpc-schemas";
import { revealSecret } from "@getpaseo/client/internal/secret-card";
import { useHostQuery } from "@/data/host-query";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { resolveSecretCardView, type SecretCardView } from "./model";

/** A value left on screen hides itself again. */
const REVEAL_MS = 60_000;

function secretCardQueryKey(serverId: string, ref: string) {
  return ["secret-card", serverId, ref] as const;
}

/** Milliseconds until the card expires, ticking each second until then. */
function useRemainingMs(expiresAt: string): number {
  const deadline = Date.parse(expiresAt);
  const [remainingMs, setRemainingMs] = useState(() => deadline - Date.now());
  const expired = remainingMs <= 0;
  useEffect(() => {
    if (expired) return;
    const timer = setInterval(() => setRemainingMs(deadline - Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadline, expired]);
  return remainingMs;
}

export interface SecretCardController {
  view: SecretCardView;
  remainingMs: number;
  access: SecretCardAccess | null;
  /** Values on screen by field index. In memory only, and only while they show. */
  revealed: Readonly<Record<number, string>>;
  reveal(fieldIndex: number): Promise<void>;
  hide(fieldIndex: number): void;
  /** The value for one copy; it does not appear on screen. */
  fetchValue(fieldIndex: number): Promise<string>;
  dismiss(): Promise<void>;
}

/**
 * A card's state on its host, and its values while the user looks at them. The query cache
 * holds the state only; a value goes from the reply into `revealed` or the clipboard.
 */
export function useSecretCard(serverId: string, card: SecretCardRow): SecretCardController {
  const { t } = useTranslation();
  const { ref } = card;
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "secretCards");
  const queryClient = useQueryClient();
  const remainingMs = useRemainingMs(card.expiresAt);
  const expired = remainingMs <= 0;
  const reachable = Boolean(client && connected && supported);

  const query = useHostQuery({
    serverId,
    queryKey: secretCardQueryKey(serverId, ref),
    dataShape: "value",
    staleTimeMs: 0,
    enabled: reachable && !expired,
    read: async (hostClient): Promise<SecretCardStatus> => {
      if (!hostClient) throw new Error(t("common.errors.daemonClientUnavailable"));
      return (await hostClient.secretCardRequest("secret_card.get_status.request", { ref })).status;
    },
  });
  const state = query.data?.state ?? null;
  const ended = expired || (state !== null && state !== "live");

  useEffect(() => {
    if (!client || !reachable || ended) return;
    const queryKey = secretCardQueryKey(serverId, ref);
    // The daemon may have restarted since the last answer, which drops every card.
    void queryClient.invalidateQueries({ queryKey });
    const observation = client.observeEvents(["secret_card.changed"]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "secret_card.changed" || message.status.ref !== ref) return;
        queryClient.setQueryData(queryKey, message.status);
      },
    });
    return () => {
      void observation
        .release()
        .catch((error) => console.warn("[SecretCard] Failed to release change feed", error));
    };
  }, [client, ended, queryClient, reachable, ref, serverId]);

  const view = resolveSecretCardView({ remainingMs, connected, supported, state });
  const live = view === "live";
  const visible = useAppVisible();
  const [revealed, setRevealed] = useState<Readonly<Record<number, string>>>({});
  const showable = live && visible;
  const showableRef = useRef(showable);
  showableRef.current = showable;

  // Gone from the host, out of reach, or the app went to the background: nothing stays shown.
  useEffect(() => {
    if (!showable) setRevealed((current) => (Object.keys(current).length > 0 ? {} : current));
  }, [showable]);

  const anyRevealed = Object.keys(revealed).length > 0;
  useEffect(() => {
    if (!anyRevealed) return;
    const timer = setTimeout(() => setRevealed({}), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [anyRevealed]);

  const fetchValue = useCallback(
    async (fieldIndex: number) => {
      if (!client) throw new Error(t("common.errors.daemonClientUnavailable"));
      return revealSecret(client, { ref, fieldIndex });
    },
    [client, ref, t],
  );
  const reveal = useCallback(
    async (fieldIndex: number) => {
      const value = await fetchValue(fieldIndex);
      // The card may have ended while the reply was on its way.
      if (showableRef.current) setRevealed((current) => ({ ...current, [fieldIndex]: value }));
    },
    [fetchValue],
  );
  const hide = useCallback((fieldIndex: number) => {
    setRevealed(({ [fieldIndex]: _hidden, ...rest }) => rest);
  }, []);
  const dismiss = useCallback(async () => {
    if (!client) throw new Error(t("common.errors.daemonClientUnavailable"));
    await client.secretCardRequest("secret_card.remove.request", { ref });
  }, [client, ref, t]);

  return {
    view,
    remainingMs,
    access: query.data?.access ?? null,
    revealed: showable ? revealed : {},
    reveal,
    hide,
    fetchValue,
    dismiss,
  };
}
