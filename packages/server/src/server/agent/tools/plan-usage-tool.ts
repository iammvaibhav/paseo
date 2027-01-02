import { z } from "zod";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import { ensureValidJson } from "../../json-utils.js";
import type { ProviderUsage } from "../../messages.js";
import type { RegisterToolFn } from "./fleet-control-tools.js";

export type ReadPlanUsage = () => Promise<ProviderUsageListResult>;

/** Providers people name by their company. */
const PROVIDER_ALIASES: Record<string, string> = {
  anthropic: "claude",
  openai: "codex",
  xai: "grok",
};

// A read another process started moments before the call still answers it.
const FRESH_SKEW_MS = 10_000;

const PLAN_USAGE_OUTPUT_SCHEMA = {
  accounts: z.array(
    z.object({
      provider: z.string(),
      account: z.string().nullable(),
      plan: z.string().nullable(),
      limits: z.array(
        z.object({
          name: z.string(),
          usedPercent: z.number().nullable(),
          leftPercent: z.number().nullable(),
          resetsAt: z.string().nullable(),
        }),
      ),
      balances: z
        .array(
          z.object({
            name: z.string(),
            used: z.number().nullable(),
            left: z.number().nullable(),
            limit: z.number().nullable(),
            unit: z.string(),
            resetsAt: z.string().nullable(),
          }),
        )
        .optional(),
      readAt: z.string().nullable(),
      ageSeconds: z.number().nullable(),
      checkAvailableAt: z.string().optional(),
      fresh: z.boolean(),
      error: z.string().optional(),
      notFreshBecause: z.string().optional(),
    }),
  ),
  guidance: z.string().optional(),
};

/** "vaibhav@example.com" → "va…@example.com": tells accounts apart without the address. */
function maskEmail(text: string): string {
  return text.replace(/([^\s@:]{1,2})[^\s@:]*@/g, "$1…@");
}

function round(value: number | null | undefined): number | null {
  return typeof value === "number" ? Math.round(value * 100) / 100 : null;
}

function providerName(usage: ProviderUsage): string {
  return maskEmail(usage.displayName);
}

function matchesProvider(usage: ProviderUsage, query: string): boolean {
  // OMP as a whole could not be read, so none of its accounts could.
  if (usage.providerId === "omp") return true;
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = plain(query);
  const names = [usage.displayName, usage.groupId ?? usage.providerId].map(plain);
  return names.some((name) => name.includes(PROVIDER_ALIASES[wanted] ?? wanted));
}

function cachedReadingReason(usage: ProviderUsage) {
  if (usage.groupId === "omp-claude" || usage.providerId === "claude") {
    return "Last Claude reading. Only opening Plan usage or pressing Refresh can request a new check.";
  }
  return "Last cached plan reading; the daemon samples usage about every five minutes.";
}

function describeAccount(usage: ProviderUsage, askedAtMs: number, nowMs: number) {
  // A card without numbers has no reading; its time is that of the failed attempt.
  const hasNumbers = usage.windows.length > 0 || (usage.balances?.length ?? 0) > 0;
  const readAtMs = hasNumbers && usage.fetchedAt ? Date.parse(usage.fetchedAt) : Number.NaN;
  const readAt = Number.isNaN(readAtMs) ? null : readAtMs;
  const error = usage.refreshError ?? usage.error;
  const fresh = !error && readAt !== null && readAt >= askedAtMs - FRESH_SKEW_MS;
  return {
    provider: providerName(usage),
    account: usage.accountEmail ? maskEmail(usage.accountEmail) : null,
    plan: usage.planLabel,
    limits: usage.windows.map((window) => ({
      name: window.label,
      usedPercent: round(window.usedPct),
      leftPercent: round(window.remainingPct),
      resetsAt: window.resetsAt ?? null,
    })),
    ...(usage.balances?.length
      ? {
          balances: usage.balances.map((balance) => ({
            name: balance.label,
            used: round(balance.used),
            left: round(balance.remaining),
            limit: round(balance.limit),
            unit: balance.unit,
            resetsAt: balance.resetsAt ?? null,
          })),
        }
      : {}),
    readAt: readAt === null ? null : new Date(readAt).toISOString(),
    ageSeconds: readAt === null ? null : Math.max(0, Math.round((nowMs - readAt) / 1000)),
    ...(usage.checkAvailableAt && Date.parse(usage.checkAvailableAt) > nowMs
      ? { checkAvailableAt: usage.checkAvailableAt }
      : {}),
    fresh,
    ...(error ? { error: maskEmail(error) } : {}),
    ...(!error && !fresh ? { notFreshBecause: cachedReadingReason(usage) } : {}),
  };
}

export function registerPlanUsageTool(options: {
  registerTool: RegisterToolFn;
  /** Absent → the tool is not offered. */
  readPlanUsage: ReadPlanUsage | null | undefined;
}): void {
  const { registerTool, readPlanUsage } = options;
  if (!readPlanUsage) return;

  registerTool(
    "fleet_plan_usage",
    {
      title: "Read plan usage",
      description:
        "Current usage of the fleet's AI subscriptions (Claude, Codex, Cursor, Grok Build, ...), the numbers of " +
        "the app's Plan usage. Claude uses the last reading without making a usage request. Per account: " +
        "plan, each limit (5 hours, week, single models) with percent used and left and its reset time, and " +
        "when it was read. fresh:false means the numbers are from readAt, not from now: say so, with the age " +
        "and the error or notFreshBecause. Read-only.",
      inputSchema: {
        provider: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Only this provider, e.g. "claude". Omitted = every provider with a login.'),
      },
      outputSchema: PLAN_USAGE_OUTPUT_SCHEMA,
    },
    async ({ provider }: { provider?: string }) => {
      const askedAtMs = Date.now();
      const usage = await readPlanUsage();
      const nowMs = Date.now();
      // Unavailable without a reason is how a fetcher says there is no login.
      const signedIn = usage.providers.filter(
        (card) => card.status !== "unavailable" || card.error || card.refreshError,
      );
      const wanted = provider
        ? signedIn.filter((card) => matchesProvider(card, provider))
        : signedIn;
      const names = [...new Set(signedIn.map(providerName))].sort();
      return {
        content: [],
        structuredContent: ensureValidJson({
          accounts: wanted.map((card) => describeAccount(card, askedAtMs, nowMs)),
          ...(wanted.length === 0
            ? {
                guidance: names.length
                  ? `No login for "${provider}". Providers with a login: ${names.join(", ")}.`
                  : "No provider has a login.",
              }
            : {}),
        }),
      };
    },
  );
}
