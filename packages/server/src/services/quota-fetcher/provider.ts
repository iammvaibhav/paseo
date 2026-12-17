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
  logger: Logger;
  fetch?: ProviderApiFetch;
}

export interface ProviderUsageFetcherManifestEntry {
  readonly providerId: string;
  readonly agentProviderIds: readonly string[];
  create(options: ProviderUsageFetcherFactoryOptions): ProviderUsageFetcher;
}
