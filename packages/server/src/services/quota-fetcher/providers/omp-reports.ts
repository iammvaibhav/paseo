import type { Logger } from "pino";
import { z } from "zod";
import { findAuthBroker, type AuthBroker } from "../../../server/session/voice/live/grok-login.js";
import type { OmpStoredAccount } from "./omp.js";
import { fetchProviderApi } from "../usage.js";

export const CLAUDE_MAX_AGE_MS = 15 * 60_000;
const REFRESH_INTERVAL_MS = 60_000;

const Report = z
  .object({
    provider: z.string(),
    fetchedAt: z.number(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    limits: z
      .array(z.object({ id: z.string(), amount: z.unknown().optional() }).passthrough())
      .optional(),
  })
  .passthrough();
type Report = z.infer<typeof Report>;
const BrokerReply = z.object({ reports: z.array(Report) });

function matches(account: OmpStoredAccount, report: Report): boolean {
  const meta = report.metadata;
  if (!meta || account.disabledCause !== null) return false;
  if (account.orgId && meta.orgId && account.orgId !== meta.orgId) return false;
  if (account.accountId && meta.accountId) return account.accountId === meta.accountId;
  if (account.email && typeof meta.email === "string")
    return account.email.toLowerCase() === meta.email.toLowerCase();
  return account.credentialId !== null && account.credentialId === meta.credentialId;
}

// OMP's cache.expires_at is retention in seconds. The inner expiresAt is the next probe
// time in ms, NOT the reading time. A header-only report is born expired on purpose.
export function readOmpSnapshot(path: string | null, accounts: Map<string, OmpStoredAccount[]>) {
  const reports = new Map<OmpStoredAccount, Report>();
  let retryAt = 0;
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!path || accounts.size === 0 || !sqlite) return { reports, retryAt };
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cache'").get())
      return { reports, retryAt };
    // Read only the value: keys can contain account identifiers. OMP versions the provider
    // segment (e.g. report:3:anthropic:default:oauth|...). Never infer a 429 from age.
    const rows = db.prepare(`SELECT key GLOB 'usage_cache:usage-throttle:*' AS held, value
      FROM cache WHERE key GLOB 'usage_cache:report:*' OR key GLOB 'usage_cache:usage-throttle:*:anthropic:default'`);
    for (const row of rows.iterate()) {
      if (typeof row.value !== "string") continue;
      let entry: { value?: unknown; expiresAt?: number } | null;
      try {
        entry = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (row.held) {
        if (typeof entry?.expiresAt === "number") retryAt = Math.max(retryAt, entry.expiresAt);
        continue;
      }
      const report = Report.safeParse(entry?.value).data;
      if (!report) continue;
      const account = accounts.get(report.provider)?.find((item) => matches(item, report));
      if (!account || (reports.get(account)?.fetchedAt ?? 0) >= report.fetchedAt) continue;
      reports.set(account, report);
    }
  } finally {
    db.close();
  }
  return { reports, retryAt };
}

// `omp usage -p X` filters *output* after fetching every provider. Only the broker's
// provider-scoped API filters before collection. Never invalidate its aggregate cache.
async function request(
  broker: AuthBroker,
  fetchApi: typeof fetch,
  provider: string,
  invalidate: boolean,
) {
  const url = new URL(invalidate ? "/v1/usage/stale" : "/v1/usage", broker.url);
  url.searchParams.set("provider", provider);
  const response = await fetchProviderApi(fetchApi, url, {
    method: invalidate ? "POST" : "GET",
    headers: { Authorization: `Bearer ${broker.token}` },
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`OMP usage broker returned ${response.status}`);
  return response.json();
}

export class OmpReportReader {
  private lastRefresh = -Infinity;
  private claudeRead: Promise<Report[]> | undefined;

  constructor(
    private readonly options: {
      home: string;
      fetch: typeof fetch;
      logger: Logger;
      broker?: () => Promise<AuthBroker | null>;
      standalone?: () => Promise<unknown>;
    },
  ) {}

  async read(path: string | null, accounts: Map<string, OmpStoredAccount[]>, fresh: boolean) {
    const initial = readOmpSnapshot(path, accounts);
    const now = Date.now();
    const findBroker = this.options.broker ?? (() => findAuthBroker(this.options.home));
    const broker = accounts.size === 0 ? null : await findBroker();
    const force = fresh && now - this.lastRefresh >= REFRESH_INTERVAL_MS;
    if (force) this.lastRefresh = now;
    const providers = [...accounts].filter(
      ([id, rows]) => id && rows.some((row) => row.disabledCause === null),
    );
    const reports: Report[] = [];
    let claudeError: string | undefined;
    let retryAt = initial.retryAt;
    await Promise.all(
      providers.map(async ([provider, rows]) => {
        const claude = provider === "anthropic";
        const cached = rows.flatMap((row) => initial.reports.get(row) ?? []);
        const due =
          claude &&
          fresh &&
          retryAt <= now &&
          rows.some((row) => {
            if (row.disabledCause !== null) return false;
            const reading = initial.reports.get(row);
            return (
              !reading ||
              now - reading.fetchedAt > CLAUDE_MAX_AGE_MS ||
              !reading.limits?.some(
                (limit) =>
                  limit.amount && (limit.id === "anthropic:5h" || limit.id === "anthropic:7d"),
              )
            );
          });
        if (claude ? !due : !broker) {
          reports.push(...cached);
          return;
        }
        const load = async () => {
          // Only a standalone installation without an auth broker can reach this path,
          // and only after a stale Claude card was explicitly opened.
          if (!broker) {
            const reply = BrokerReply.parse(await this.options.standalone?.());
            return reply.reports.filter((report) => report.provider === provider);
          }
          if (!claude && force) await request(broker, this.options.fetch, provider, true);
          const reply = BrokerReply.parse(
            await request(broker, this.options.fetch, provider, false),
          );
          return reply.reports.filter((report) => report.provider === provider);
        };
        let incoming: Report[] = [];
        try {
          if (claude) {
            this.claudeRead ??= load().finally(() => {
              this.claudeRead = undefined;
            });
            incoming = await this.claudeRead;
          } else {
            incoming = await load();
          }
        } catch (err) {
          this.options.logger.warn({ err, provider }, "Could not read OMP plan");
          if (claude) claudeError = "Could not reach the usage reader";
        }
        if (claude) {
          // OMP returns HTTP 200 and the last report on an upstream 429. The hold is
          // committed before the reply. Another model answer can also race the read.
          const latest = readOmpSnapshot(path, accounts);
          retryAt = latest.retryAt;
          for (const row of rows) {
            if (row.disabledCause !== null) continue;
            const stored = latest.reports.get(row) ?? initial.reports.get(row);
            const fetched = incoming.find((report) => matches(row, report));
            const best =
              fetched && (!stored || fetched.fetchedAt >= stored.fetchedAt) ? fetched : stored;
            if (best) reports.push(best);
          }
        } else {
          reports.push(...(incoming.length ? incoming : cached));
        }
      }),
    );
    return {
      reports,
      accountsWithoutUsage: (accounts.get("anthropic") ?? [])
        .filter((row) => row.disabledCause === null)
        .map(({ provider, email, accountId }) => ({ provider, email, accountId })),
      retryAt: retryAt > Date.now() ? retryAt : undefined,
      claudeError,
    };
  }
}
