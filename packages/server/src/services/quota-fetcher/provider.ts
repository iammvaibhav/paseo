import type { Logger } from "pino";
import type { ProviderUsage } from "../../server/messages.js";

export type ProviderApiFetch = typeof fetch;

export interface ProviderUsageFetcher {
  readonly providerId: string;
  readonly displayName: string;
  readonly agentProviderIds?: readonly string[];
  /** Whole-fetch budget; defaults to the shared per-provider budget in usage.ts. */
  readonly fetchTimeoutMs?: number;
  /**
   * One fetcher may expand into multiple usage cards (e.g. OMP multi-provider auth).
   * Return a single card or an array of cards.
   */
  fetchUsage(): Promise<ProviderUsage | ProviderUsage[]>;
  /**
   * True while background refreshes must skip this fetcher because its upstream is
   * rate-limiting it and every poll would extend the limit. Forced refreshes still run it.
   */
  isBackgroundRefreshPaused?(): boolean;
  /**
   * Spend one saved rate-limit reset on the account behind `card`. Only fetchers whose cards
   * carry `resetCredits` implement it. Irreversible: callers confirm with the user first and
   * never retry automatically.
   */
  redeemResetCredit?(input: {
    card: ProviderUsage;
    creditId: string;
  }): Promise<ProviderUsageResetRedeemResult>;
}

export interface ProviderUsageResetRedeemResult {
  redeemed: boolean;
  message: string | null;
  error: string | null;
}

export interface ProviderUsageFetcherFactoryOptions {
  logger: Logger;
  fetch?: ProviderApiFetch;
}

export interface ProviderUsageFetcherManifestEntry {
  readonly providerId: string;
  readonly agentProviderIds: readonly string[];
  create(options: ProviderUsageFetcherFactoryOptions): ProviderUsageFetcher;
}
