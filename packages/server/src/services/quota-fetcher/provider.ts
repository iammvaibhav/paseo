import type { Logger } from "pino";
import type { ProviderUsage, ProviderUsageHistory } from "../../server/messages.js";
import type { DaemonDatabase } from "../../server/database/index.js";
import type { FindBrokerHostUsage } from "./omp-broker.js";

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
   *
   * `fresh` means someone asked for the numbers of this moment: skip caches between Paseo and
   * the provider, as far as the provider's rate limits allow.
   */
  fetchUsage(options?: { fresh?: boolean }): Promise<ProviderUsage | ProviderUsage[]>;
  readHistory?(card: ProviderUsage): Promise<ProviderUsageHistory>;
  /**
   * True when the last fetchUsage() returned, but some of its cards are old data the upstream
   * would not refresh (a rate-limited usage endpoint). The service then backs off background
   * refreshes as it does for a failed fetch, so polling never extends the limit. Forced
   * refreshes still run.
   */
  isUpstreamFailing?(): boolean;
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
  database?: DaemonDatabase;
  logger: Logger;
  fetch?: ProviderApiFetch;
  findBrokerHostUsage?: FindBrokerHostUsage;
}

export interface ProviderUsageFetcherManifestEntry {
  readonly providerId: string;
  readonly agentProviderIds: readonly string[];
  create(options: ProviderUsageFetcherFactoryOptions): ProviderUsageFetcher;
}
