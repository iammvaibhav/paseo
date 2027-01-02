import type { Logger } from "pino";
import type { ProviderUsage, ProviderUsageHistory } from "../../server/messages.js";
import type { DaemonDatabase } from "../../server/database/index.js";
import { createProviderUsageFetchers } from "./manifest.js";
import type { FindBrokerHostUsage } from "./omp-broker.js";
import type {
  ProviderApiFetch,
  ProviderUsageFetcher,
  ProviderUsageResetRedeemResult,
} from "./provider.js";
import {
  markBestAlternative,
  unavailableUsage,
  withHeadroom,
  withProviderTimeout,
} from "./usage.js";

export interface ProviderUsageServiceOptions {
  database?: DaemonDatabase;
  logger: Logger;
  fetchers?: ProviderUsageFetcher[];
  fetch?: ProviderApiFetch;
  /** Where OMP usage comes from when another host runs OMP's auth broker. */
  findBrokerHostUsage?: FindBrokerHostUsage;
  cacheTtlMs?: number;
  now?: () => number;
  isFetcherEnabled?: (fetcher: ProviderUsageFetcher) => boolean;
  // Called after every completed fresh fetch (client-triggered or RPC
  // force-refresh) so the owner can push the updated usage to clients.
  onUsageRefreshed?: (result: ProviderUsageListResult) => void;
  // COMPAT(fastProviderUsage): per-provider push. Called as each individual
  // fetcher finishes its background refresh; the owner broadcasts
  // provider.usage.updated with just that provider's cards.
  onProviderRefreshed?: (result: ProviderUsageProviderResult) => void;
}
export interface ProviderUsageListResult {
  fetchedAt: string;
  providers: ProviderUsage[];
}

export interface ProviderUsageProviderResult {
  fetchedAt: string;
  providerId: string;
  providers: ProviderUsage[];
}

const DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
// COMPAT(fastProviderUsage): background revalidation cadence once a client has
// asked for usage. listUsage answers from cache instantly; this keeps the cache
// warm. For Claude this samples model-response headers, never the usage endpoint.
const BACKGROUND_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
// A fetcher whose last refresh failed waits
// twice as long per failure before the next background attempt, capped here. Opening Plan
// usage forces a refresh regardless.
const MAX_BACKGROUND_BACKOFF_MS = 30 * 60 * 1000;
// A card its fetcher stopped reporting (a removed login) leaves the cache after this long.
// The grace keeps one failed `omp usage` run from blanking cards that come straight back.
const MISSING_CARD_GRACE_MS = 5 * 60 * 1000;
export class ProviderUsageService {
  private readonly logger: Logger;
  private readonly fetchers: ProviderUsageFetcher[];
  private readonly cacheTtlMs: number;
  private readonly onUsageRefreshed: (result: ProviderUsageListResult) => void;
  private readonly onProviderRefreshed: (result: ProviderUsageProviderResult) => void;
  private readonly isFetcherEnabled: (fetcher: ProviderUsageFetcher) => boolean;
  private readonly now: () => number;
  private cached: { fetchedAtMs: number; result: ProviderUsageListResult } | null = null;
  private inFlight: Promise<ProviderUsageListResult> | null = null;
  private initialDemand = false;
  private readonly providerInFlight = new Map<
    string,
    { run: Promise<ProviderUsage[]>; fresh: boolean }
  >();
  private readonly providerLastRefreshMs = new Map<string, number>();
  // Consecutive failed refreshes per fetcher and when background refreshes may try again.
  private readonly providerHealth = new Map<
    string,
    { failures: number; nextAttemptAtMs: number }
  >();
  // Which fetcher produced each cached card and when it last reported it, so a card-level
  // action reaches its owner and a card the owner stopped reporting can be evicted.
  private readonly cardOwners = new Map<
    string,
    { fetcher: ProviderUsageFetcher; seenAtMs: number }
  >();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private historyTimer?: NodeJS.Timeout;
  private enablementChangedDuringFetch = false;
  private disposed = false;
  constructor(options: ProviderUsageServiceOptions) {
    this.logger = options.logger.child({ module: "provider-usage-service" });
    this.fetchers =
      options.fetchers ??
      createProviderUsageFetchers({
        database: options.database,
        logger: this.logger,
        fetch: options.fetch,
        findBrokerHostUsage: options.findBrokerHostUsage,
      });
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS;
    this.onUsageRefreshed = options.onUsageRefreshed ?? (() => {});
    this.onProviderRefreshed = options.onProviderRefreshed ?? (() => {});
    this.isFetcherEnabled = options.isFetcherEnabled ?? (() => true);
    this.now = options.now ?? Date.now;
  }

  // Never call listUsage here: even a cache miss must not trigger a provider refresh.
  async readHistory(id: string): Promise<ProviderUsageHistory> {
    const card = this.cached?.result.providers.find((item) => item.historyId === id);
    const owner = card && this.cardOwners.get(providerCardKey(card))?.fetcher;
    if (!card || !owner?.readHistory || !this.isFetcherEnabled(owner)) {
      throw new Error("Plan history is not available for this account.");
    }
    return owner.readHistory(card);
  }

  async listUsage(options?: {
    forceRefresh?: boolean;
    providerId?: string;
  }): Promise<ProviderUsageListResult> {
    const nowMs = this.now();
    const scope = options?.providerId?.trim() || undefined;
    const cached = this.cached;
    if (cached && this.isFresh(cached, nowMs) && !options?.forceRefresh) {
      return this.applyScope(this.withRefreshState(cached.result), scope);
    }
    // Stale-while-revalidate: serve the cached snapshot instantly and refresh
    // each provider independently in the background; per-provider pushes stream
    // the fresh cards as they land. Cards whose refresh is running say so.
    if (cached) {
      this.refreshInBackground({ force: options?.forceRefresh, scope });
      return this.applyScope(this.withRefreshState(cached.result), scope);
    }

    if (this.inFlight) {
      // A real open can race the initial connection's passive cache fill.
      const followUp = options?.forceRefresh && !this.initialDemand;
      const initial = await this.inFlight;
      if (followUp) return this.listUsage(options);
      return this.applyScope(initial, scope);
    }

    this.initialDemand = options?.forceRefresh === true && !scope;
    this.scheduleHistorySample();
    const request = this.fetchFreshUsage(nowMs, options?.forceRefresh === true, scope);
    this.inFlight = request;
    try {
      const result = await request;
      if (this.enablementChangedDuringFetch) {
        this.enablementChangedDuringFetch = false;
        this.cached = null;
        this.inFlight = null;
        return await this.listUsage(options);
      }
      return this.applyScope(result, scope);
    } finally {
      if (this.inFlight === request) {
        this.inFlight = null;
      }
    }
  }

  /**
   * Usage after every provider has refreshed, where `listUsage` answers with the cached cards
   * and refreshes behind them. `fresh` reads the providers now; without it a reading younger
   * than the cache lifetime is good enough. Calls at the same moment share one read.
   */
  async readUsage(options: {
    fresh: boolean;
    providerId?: string;
  }): Promise<ProviderUsageListResult> {
    const scope = options.providerId?.trim() || undefined;
    if (!this.cached) {
      if (!this.inFlight || !options.fresh || this.initialDemand) {
        return this.listUsage({ forceRefresh: options.fresh, providerId: scope });
      }
      await this.inFlight;
    }
    await Promise.all(
      this.fetchers
        .filter((fetcher) => this.isFetcherEnabled(fetcher))
        .map((fetcher) =>
          this.refreshOneProvider(fetcher, {
            force: options.fresh && requestsFetcher(fetcher, scope),
          }),
        ),
    );
    return this.applyScope(
      this.cached?.result ?? (await this.listUsage()),
      options.providerId?.trim() || undefined,
    );
  }

  private isFresh(
    cached: { fetchedAtMs: number; result: ProviderUsageListResult },
    nowMs: number,
  ): boolean {
    return nowMs - cached.fetchedAtMs < this.cacheTtlMs;
  }

  /** Marks the cards whose fetcher is refreshing right now; their push clears the mark. */
  private withRefreshState(result: ProviderUsageListResult): ProviderUsageListResult {
    if (this.providerInFlight.size === 0) return result;
    return {
      fetchedAt: result.fetchedAt,
      providers: result.providers.map((usage) => {
        const ownerId =
          this.cardOwners.get(providerCardKey(usage))?.fetcher.providerId ?? usage.providerId;
        return this.providerInFlight.has(ownerId) ? { ...usage, refreshing: true } : usage;
      }),
    };
  }

  /**
   * Records how a refresh of `fetcher` went. Each consecutive failure doubles the wait before
   * the next background attempt, up to MAX_BACKGROUND_BACKOFF_MS; a clean refresh resets it.
   */
  private recordAttempt(fetcher: ProviderUsageFetcher, failed: boolean): void {
    const failures = failed ? (this.providerHealth.get(fetcher.providerId)?.failures ?? 0) + 1 : 0;
    const delayMs = failed
      ? Math.min(BACKGROUND_REFRESH_INTERVAL_MS * 2 ** failures, MAX_BACKGROUND_BACKOFF_MS)
      : 0;
    this.providerHealth.set(fetcher.providerId, {
      failures,
      nextAttemptAtMs: this.now() + delayMs,
    });
  }

  /** Cards showing old data get the time the daemon will try again on its own. */
  private withRetryTime(cards: ProviderUsage[], fetcher: ProviderUsageFetcher): ProviderUsage[] {
    const health = this.providerHealth.get(fetcher.providerId);
    if (!health || health.failures === 0) return cards;
    const nextRefreshAt = new Date(health.nextAttemptAtMs).toISOString();
    return cards.map((usage) =>
      usage.refreshError && !isClaude(usage) ? { ...usage, nextRefreshAt } : usage,
    );
  }

  private applyScope(
    result: ProviderUsageListResult,
    scope: string | undefined,
  ): ProviderUsageListResult {
    return scope ? this.scopeResult(result, scope) : result;
  }

  /**
   * A client connected. Serve from cache and revalidate in the background when
   * stale, so the newly opened app renders instantly and fresh cards stream in
   * via pushes; the refresh broadcast reaches every connected client.
   */
  notifyClientConnected(): void {
    const nowMs = this.now();
    if (this.cached && nowMs - this.cached.fetchedAtMs < this.cacheTtlMs) {
      return;
    }
    if (this.cached) {
      this.refreshInBackground();
      return;
    }
    void this.listUsage();
  }
  /**
   * The set of enabled providers has changed in configuration.
   * Drops cached usage and triggers a fresh fetch so disabled provider cards
   * disappear immediately and newly enabled ones are fetched and broadcast.
   */
  notifyProviderEnablementChanged(): void {
    if (this.disposed) {
      return;
    }
    this.cached = null;
    if (this.inFlight) {
      this.enablementChangedDuringFetch = true;
      return;
    }
    void this.listUsage();
  }

  /**
   * Spend one saved rate-limit reset on a cached card's account, then refresh that
   * provider so every client sees the new counts. Never retried: a lost response must not
   * turn into a second spend.
   */
  async redeemResetCredit(input: {
    providerId: string;
    accountEmail?: string;
    creditId: string;
  }): Promise<ProviderUsageResetRedeemResult> {
    const card = this.cached?.result.providers.find(
      (usage) =>
        usage.providerId === input.providerId &&
        (input.accountEmail === undefined || usage.accountEmail === input.accountEmail),
    );
    const fetcher = card ? this.cardOwners.get(providerCardKey(card))?.fetcher : undefined;
    if (!card || !fetcher?.redeemResetCredit) {
      return {
        redeemed: false,
        message: null,
        error: "This account has no saved resets on this host. Refresh usage and try again.",
      };
    }
    try {
      return await fetcher.redeemResetCredit({ card, creditId: input.creditId });
    } finally {
      // A redemption is not permission to make another usage request.
      this.providerLastRefreshMs.delete(fetcher.providerId);
      void this.refreshOneProvider(fetcher);
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.historyTimer);
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private scopeResult(
    result: ProviderUsageListResult,
    providerId: string,
  ): ProviderUsageListResult {
    const wanted = providerId.toLowerCase();
    return {
      fetchedAt: result.fetchedAt,
      providers: result.providers.filter(
        (usage) =>
          usage.providerId.toLowerCase() === wanted || usage.groupId?.toLowerCase() === wanted,
      ),
    };
  }

  private ensureBackgroundTimer(): void {
    if (this.refreshTimer || this.disposed) return;
    this.refreshTimer = setInterval(() => {
      if (this.disposed) return;
      if (!this.cached) return;
      this.refreshInBackground();
    }, BACKGROUND_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();
  }

  // The cache holds only the latest reply. A five-minute TTL checked on an unrelated
  // five-minute clock can skip a whole bucket after an open, a slow call or backoff.
  private scheduleHistorySample(): void {
    if (
      this.disposed ||
      this.historyTimer ||
      !this.fetchers.some((fetcher) => fetcher.sampleHistory)
    )
      return;
    const interval = 5 * 60_000;
    const delay = interval - (this.now() % interval);
    this.historyTimer = setTimeout(() => {
      this.historyTimer = undefined;
      this.scheduleHistorySample();
      for (const fetcher of this.fetchers) {
        if (!fetcher.sampleHistory || !this.isFetcherEnabled(fetcher)) continue;
        void fetcher.sampleHistory().catch((err) => {
          this.logger.warn(
            { err, providerId: fetcher.providerId },
            "Could not sample local plan history",
          );
        });
      }
    }, delay);
    this.historyTimer.unref?.();
  }

  private refreshInBackground(options?: { force?: boolean; scope?: string }): void {
    this.ensureBackgroundTimer();
    const activeFetchers = this.fetchers.filter((fetcher) => this.isFetcherEnabled(fetcher));
    for (const fetcher of activeFetchers) {
      void this.refreshOneProvider(fetcher, {
        force: options?.force && requestsFetcher(fetcher, options.scope),
      });
    }
  }

  private async refreshOneProvider(
    fetcher: ProviderUsageFetcher,
    options?: { force?: boolean },
  ): Promise<ProviderUsage[]> {
    const key = fetcher.providerId;
    const fresh = options?.force === true;
    const running = this.providerInFlight.get(key);
    if (running && (running.fresh || !fresh)) return running.run;
    if (!fresh && this.cached && !this.isRefreshDue(fetcher)) {
      return this.cardsForFetcher(this.cached.result, fetcher);
    }
    // A background refresh may be answered from a cache, so a fresh read follows it.
    const run = running
      ? running.run.then(() => this.fetchOneProvider(fetcher, true))
      : this.fetchOneProvider(fetcher, fresh);
    this.providerInFlight.set(key, { run, fresh });
    try {
      return await run;
    } finally {
      if (this.providerInFlight.get(key)?.run === run) {
        this.providerInFlight.delete(key);
      }
    }
  }

  /** Whether a background refresh may run: the last one is old, and no failure backoff holds. */
  private isRefreshDue(fetcher: ProviderUsageFetcher): boolean {
    const nowMs = this.now();
    const lastMs = this.providerLastRefreshMs.get(fetcher.providerId) ?? -Infinity;
    const health = this.providerHealth.get(fetcher.providerId);
    return nowMs - lastMs >= this.cacheTtlMs && nowMs >= (health?.nextAttemptAtMs ?? 0);
  }

  private cardsForFetcher(
    result: ProviderUsageListResult,
    fetcher: ProviderUsageFetcher,
  ): ProviderUsage[] {
    const ids = new Set(
      [fetcher.providerId, ...(fetcher.agentProviderIds ?? [])].map((id) => id.toLowerCase()),
    );
    return result.providers.filter(
      (usage) =>
        ids.has(usage.providerId.toLowerCase()) ||
        (usage.groupId ? ids.has(usage.groupId.toLowerCase()) : false),
    );
  }

  private recordCardOwner(cards: ProviderUsage[], fetcher: ProviderUsageFetcher): void {
    const seenAtMs = this.now();
    for (const card of cards) this.cardOwners.set(providerCardKey(card), { fetcher, seenAtMs });
  }

  private normalizeCards(
    value: ProviderUsage | ProviderUsage[],
    fetchedAt: string,
  ): ProviderUsage[] {
    const list = Array.isArray(value) ? value : [value];
    const nowMs = this.now();
    // A fetcher that knows when its data was really fetched (OMP serving a cached report)
    // keeps that time, so "Updated Xm ago" never dresses old numbers up as fresh.
    return list.map((usage) =>
      withHeadroom({ ...usage, fetchedAt: usage.fetchedAt ?? fetchedAt }, nowMs),
    );
  }

  /**
   * Fold one fetcher's fresh cards into the cache. When `reporter` fetched successfully,
   * its cached cards missing from `fresh` for longer than the grace are dropped: a login
   * removed from OMP must not live on as a ghost card until the daemon restarts. A failed
   * fetch (`reporter` null) evicts nothing.
   */
  private mergeProviders(
    all: ProviderUsage[],
    fresh: ProviderUsage[],
    reporter: ProviderUsageFetcher | null,
  ): ProviderUsage[] {
    const freshKeys = new Set(fresh.map((usage) => providerCardKey(usage)));
    const nowMs = this.now();
    const kept = all.filter((usage) => {
      const key = providerCardKey(usage);
      if (freshKeys.has(key)) return false;
      // The placeholder a failed fetch left behind (keyed by the fetcher id) goes as soon as
      // the fetcher answers again.
      if (reporter && usage.providerId === reporter.providerId) return false;
      const owner = this.cardOwners.get(key);
      if (!reporter || owner?.fetcher !== reporter) return true;
      if (nowMs - owner.seenAtMs < MISSING_CARD_GRACE_MS) return true;
      this.cardOwners.delete(key);
      return false;
    });
    return [...kept, ...fresh];
  }

  /**
   * An account its fetcher could not read keeps its last known numbers, labelled with the
   * reason, like the cards of a refresh that failed as a whole.
   */
  private withLastKnownNumbers(cards: ProviderUsage[]): ProviderUsage[] {
    return cards.map((usage) => {
      if (usage.status === "available" || !usage.error) return usage;
      const key = providerCardKey(usage);
      const last = this.cached?.result.providers.find(
        (cached) => cached.status === "available" && providerCardKey(cached) === key,
      );
      if (!last) return usage;
      return withHeadroom(
        {
          ...last,
          refreshError:
            isClaude(usage) &&
            (usage.checkAvailableAt ||
              (last.fetchedAt && this.now() - Date.parse(last.fetchedAt) <= 15 * 60_000))
              ? undefined
              : usage.error,
          nextRefreshAt: usage.nextRefreshAt,
          checkAvailableAt: usage.checkAvailableAt,
        },
        this.now(),
      );
    });
  }

  /**
   * A failed refresh keeps the fetcher's last cards, labelled with why the refresh failed,
   * so the user sees old numbers as old instead of losing them or trusting them. A fetcher
   * with no cards yet gets one error card.
   */
  private failedRefreshCards(
    fetcher: ProviderUsageFetcher,
    message: string,
    fetchedAt: string,
  ): ProviderUsage[] {
    const previous = (this.cached?.result.providers ?? []).filter(
      (usage) => this.cardOwners.get(providerCardKey(usage))?.fetcher === fetcher,
    );
    if (previous.length > 0) {
      // Copies: the cached cards stay as they were until the merge replaces them.
      const labelled: ProviderUsage[] = [];
      for (const usage of previous) {
        const recent =
          isClaude(usage) &&
          usage.fetchedAt &&
          this.now() - Date.parse(usage.fetchedAt) <= 15 * 60_000;
        labelled.push(recent ? usage : { ...usage, refreshError: message });
      }
      return labelled;
    }
    return [
      withHeadroom(
        {
          ...unavailableUsage({
            providerId: fetcher.providerId,
            displayName: fetcher.displayName,
            error: message,
          }),
          fetchedAt,
        },
        this.now(),
      ),
    ];
  }

  private async fetchOneProvider(
    fetcher: ProviderUsageFetcher,
    fresh: boolean,
  ): Promise<ProviderUsage[]> {
    const fetchedAt = new Date(this.now()).toISOString();
    let cards: ProviderUsage[];
    let reporter: ProviderUsageFetcher | null = null;
    try {
      const value = await withProviderTimeout(
        fetcher.fetchUsage({ fresh }),
        fetcher.fetchTimeoutMs,
      );
      cards = this.withLastKnownNumbers(this.normalizeCards(value, fetchedAt));
      this.recordCardOwner(cards, fetcher);
      reporter = fetcher;
      this.recordAttempt(fetcher, false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { err: error, providerId: fetcher.providerId },
        "Provider usage fetch failed",
      );
      this.recordAttempt(fetcher, true);
      cards = this.failedRefreshCards(fetcher, message, fetchedAt);
    }
    cards = this.withRetryTime(cards, fetcher);
    // Count from the start, so a few seconds spent on other providers don't skip a tick.
    this.providerLastRefreshMs.set(fetcher.providerId, Date.parse(fetchedAt));
    const previous = this.cached?.result.providers ?? [];
    const merged = markBestAlternative(this.mergeProviders(previous, cards, reporter), this.now());
    const oldestRefreshMs = this.oldestRefreshMs();
    this.cached = {
      fetchedAtMs: oldestRefreshMs,
      result: { fetchedAt: new Date(oldestRefreshMs).toISOString(), providers: merged },
    };
    this.onProviderRefreshed({ fetchedAt, providerId: fetcher.providerId, providers: cards });
    return cards;
  }

  /** The list is as old as the provider that has gone longest without a refresh. */
  private oldestRefreshMs(): number {
    const refreshes = this.fetchers
      .filter((fetcher) => this.isFetcherEnabled(fetcher))
      .map((fetcher) => this.providerLastRefreshMs.get(fetcher.providerId))
      .filter((refreshedAtMs) => refreshedAtMs !== undefined);
    return refreshes.length > 0 ? Math.min(...refreshes) : this.now();
  }

  private async fetchFreshUsage(
    nowMs: number,
    force: boolean,
    scope?: string,
  ): Promise<ProviderUsageListResult> {
    const activeFetchers = this.fetchers.filter((fetcher) => this.isFetcherEnabled(fetcher));
    const settled = await Promise.allSettled(
      activeFetchers.map((fetcher) =>
        withProviderTimeout(
          fetcher.fetchUsage({ fresh: force && requestsFetcher(fetcher, scope) }),
          fetcher.fetchTimeoutMs,
        ),
      ),
    );
    const fetchedAt = new Date(nowMs).toISOString();
    const providers: ProviderUsage[] = [];
    for (const [index, result] of settled.entries()) {
      const fetcher = activeFetchers[index]!;
      if (result.status === "fulfilled") {
        const value = result.value;
        const cards = this.normalizeCards(value, fetchedAt);
        this.recordCardOwner(cards, fetcher);
        this.recordAttempt(fetcher, false);
        providers.push(...this.withRetryTime(cards, fetcher));
        this.providerLastRefreshMs.set(fetcher.providerId, nowMs);
        continue;
      }
      this.logger.warn(
        { err: result.reason, providerId: fetcher.providerId },
        "Provider usage fetch failed",
      );
      this.recordAttempt(fetcher, true);
      providers.push(
        withHeadroom(
          {
            ...unavailableUsage({
              providerId: fetcher.providerId,
              displayName: fetcher.displayName,
              error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            }),
            fetchedAt,
          },
          nowMs,
        ),
      );
    }

    const withHints = markBestAlternative(providers, nowMs);
    const result = { fetchedAt, providers: withHints };
    this.cached = { fetchedAtMs: nowMs, result };
    this.ensureBackgroundTimer();
    this.onUsageRefreshed(result);
    return result;
  }
}

function isClaude(usage: ProviderUsage): boolean {
  return usage.groupId === "omp-claude" || usage.providerId === "claude";
}

function requestsFetcher(fetcher: ProviderUsageFetcher, scope?: string): boolean {
  return (
    !scope ||
    scope === fetcher.providerId ||
    (fetcher.providerId === "omp" && scope.split(":")[0] === "omp-claude")
  );
}

function providerCardKey(usage: ProviderUsage): string {
  return [usage.providerId, usage.groupId ?? "", usage.accountEmail ?? ""].join(":");
}
