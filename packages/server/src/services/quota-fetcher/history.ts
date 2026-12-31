import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { localTokensMigration } from "./local-tokens.js";
import type { ProviderUsage, ProviderUsageHistory } from "../../server/messages.js";
import type { DaemonDatabase, SchemaModule } from "../../server/database/index.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const providers: Record<string, string> = {
  "omp-claude": "anthropic",
  "omp-codex": "openai-codex",
  "omp-cursor": "cursor",
  "omp-grok-build": "grok-build",
};

// OMP owns agent.db. Its last sample in an hour can replace an earlier one, and a
// Paseo-only adapter never reaches it. Keep only bounded supplements in paseo.db.
export const planUsageSchema: SchemaModule = {
  name: "plan_usage",
  migrations: [
    {
      up(sql) {
        sql.exec(`CREATE TABLE plan_usage_samples (
      account TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL,
      bucket INTEGER NOT NULL, at INTEGER NOT NULL, pct REAL NOT NULL,
      reset INTEGER, step INTEGER NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(account, id, label, bucket)
    ) WITHOUT ROWID;
    CREATE INDEX plan_usage_expiry ON plan_usage_samples(expires)`);
      },
    },
    localTokensMigration,
  ],
};

type Limit = ProviderUsageHistory["limits"][number];
type Sample = Limit["points"][number] & Pick<Limit, "id" | "label">;

export function historyId(card: ProviderUsage): string | undefined {
  const provider = providers[card.groupId ?? ""];
  if (!provider) return undefined;
  const account = card.accountEmail?.toLowerCase() || card.providerId;
  return createHash("sha256").update(`${provider}:${account}`).digest("hex");
}

function samples(card: ProviderUsage, now: number): Sample[] {
  if (card.status !== "available" || card.refreshError) return [];
  const at = card.fetchedAt ? Date.parse(card.fetchedAt) : now;
  if (!Number.isFinite(at)) return [];
  const rows: Sample[] = [];
  for (const { id, label, usedPct, resetsAt } of card.windows) {
    if (usedPct == null) continue;
    const step = /5\s*h/i.test(label) ? 5 : 60;
    rows.push({ id, label, at, pct: usedPct, reset: resetsAt ? Date.parse(resetsAt) : null, step });
  }
  for (const { id, label, used, limit, resetsAt } of card.balances ?? []) {
    if (used == null || !limit || limit < 0 || rows.some((row) => row.id === id)) continue;
    rows.push({
      id,
      label,
      at,
      pct: (100 * used) / limit,
      reset: resetsAt ? Date.parse(resetsAt) : null,
      step: 60,
    });
  }
  return rows;
}

export function savePlanSamples(
  database: DaemonDatabase,
  cards: ProviderUsage[],
  now: number,
): void {
  database.write((sql) => {
    sql.run("DELETE FROM plan_usage_samples WHERE expires <= ?", now);
    for (const card of cards) {
      if (!card.historyId) continue;
      for (const row of samples(card, now)) {
        const expires = row.at + (row.step === 5 ? 7 : 62) * DAY;
        if (expires <= now) continue;
        sql.run(
          `INSERT INTO plan_usage_samples (account,id,label,bucket,at,pct,reset,step,expires)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(account,id,label,bucket) DO UPDATE SET
          at=excluded.at,pct=excluded.pct,reset=excluded.reset,expires=excluded.expires
          WHERE excluded.at > plan_usage_samples.at`,
          card.historyId,
          row.id,
          row.label,
          Math.floor(row.at / (row.step * 60000)),
          row.at,
          row.pct,
          row.reset,
          row.step,
          expires,
        );
      }
    }
  });
}

// A label can change on the same limit id (Codex primary: 5 hours → 7 days),
// or the id can change under a stable label (secondary → primary).
function mergeSamples(rows: Sample[]): Limit[] {
  const series = new Map<string, Limit>();
  for (const { id, label, ...point } of rows.sort((a, b) => a.at - b.at)) {
    let limit = series.get(label);
    if (!limit) {
      limit = { id, label, points: [] };
      series.set(label, limit);
    }
    const last = limit.points.at(-1);
    if (last?.at === point.at) {
      last.step = Math.min(last.step, point.step);
      continue;
    }
    limit.id = id;
    limit.points.push(point);
  }
  return [...series.values()].sort(
    (a, b) => (b.points.at(-1)?.at ?? 0) - (a.points.at(-1)?.at ?? 0),
  );
}

function localReports(
  database: DaemonDatabase,
  provider: string,
  since: number,
): ProviderUsageHistory["tokens"] {
  return database.read((sql) =>
    sql.all(
      `SELECT MAX(at) AS at, ? AS host, model, SUM(input) AS input,
    SUM(cached) AS cached, SUM(written) AS write, SUM(output) AS output,
    CASE WHEN COUNT(usd)=COUNT(*) THEN SUM(usd) END AS usd
    FROM plan_usage_calls WHERE provider=? AND at>=? GROUP BY model,at/300000`,
      hostname(),
      provider,
      since,
    ),
  );
}

export function readPlanHistory(
  database: DaemonDatabase,
  path: string | null,
  card: ProviderUsage,
  now: number,
  readerTokens: NonNullable<ProviderUsageHistory["readerTokens"]> = "unavailable",
): ProviderUsageHistory {
  const provider = providers[card.groupId ?? ""];
  const account = card.historyId;
  if (!provider || !account) throw new Error("No history for this plan");
  const since = now - 62 * DAY;
  const rows = database.read((sql) =>
    sql.all<Sample>(
      `SELECT id,label,at,pct,reset,step FROM plan_usage_samples
    WHERE account=? AND expires>? AND at>=?`,
      account,
      now,
      since,
    ),
  );
  let tokens: ProviderUsageHistory["tokens"] = [];
  let combinedAccounts = card.providerId !== card.groupId || !card.accountEmail;
  if (path) {
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) throw new Error("Plan history needs SQLite.");
    const { DatabaseSync } = sqlite;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = new Set(
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('usage_history','client_usage','clients')`,
          )
          .all()
          .map((row) => row.name),
      );
      // No account filter means no historical import, never an unscoped read.
      if (tables.has("usage_history") && card.accountEmail) {
        // Historical reports may still include a second account no longer signed in.
        combinedAccounts ||= Boolean(
          db
            .prepare(`SELECT 1 FROM usage_history WHERE provider=?
          AND recorded_at>=? AND email IS NOT ? COLLATE NOCASE LIMIT 1`)
            .get(provider, since, card.accountEmail),
        );
        const result =
          db.prepare(`SELECT limit_id AS id, COALESCE(label,window_label,limit_id) AS label,
          recorded_at AS at, used_fraction*100 AS pct, resets_at AS reset, 60 AS step
          FROM usage_history WHERE provider=? AND email=? COLLATE NOCASE AND recorded_at>=? AND used_fraction IS NOT NULL`);
        for (const row of result.iterate(provider, card.accountEmail, since))
          rows.push(row as Sample);
      }
      // Client reports are provider-wide, never attributed to an individual plan.
      if (tables.has("client_usage") && tables.has("clients")) {
        tokens = db
          .prepare(`SELECT u.recorded_at AS at, COALESCE(c.hostname,'Unknown host') AS host, u.model,
          u.input_tokens AS input, u.output_tokens AS output, u.cache_read_tokens AS cached,
          u.cache_write_tokens AS write, CASE WHEN u.cost_usd>0 THEN u.cost_usd END AS usd
          FROM client_usage u LEFT JOIN clients c ON c.install_id=u.install_id
          WHERE u.provider=? AND u.recorded_at>=? AND c.hostname IS NOT ? COLLATE NOCASE
          AND u.input_tokens+u.output_tokens+u.cache_read_tokens+u.cache_write_tokens>0
          ORDER BY u.recorded_at`)
          .all(provider, since, hostname()) as ProviderUsageHistory["tokens"];
      }
    } finally {
      db.close();
    }
  }
  // Some broker configurations also report this machine as a client. The
  // local transcript wins for that host; client buckets cannot be de-duplicated by id.
  if (readerTokens === "included") {
    const local = localReports(database, provider, since);
    if (local.length) tokens = tokens.concat(local).sort((a, b) => a.at - b.at);
  }
  return { asOf: now, limits: mergeSamples(rows), tokens, readerTokens, combinedAccounts };
}
