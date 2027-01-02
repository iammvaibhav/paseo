import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { hostname } from "node:os";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { LocalTokenIndex } from "./local-tokens.js";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../../server/database/index.js";
import type { ProviderUsage } from "../../server/messages.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { historyId, planUsageSchema, readPlanHistory, savePlanSamples } from "./history.js";
import { OmpQuotaProvider } from "./providers/omp.js";
import { ProviderUsageService } from "./service.js";

const logger = createTestLogger();
const now = Date.parse("2026-12-31T10:00:00Z");
const day = 86_400_000;
function card(
  provider: string,
  email: string,
  label: string,
  pct: number,
  at = now,
): ProviderUsage {
  const usage: ProviderUsage = {
    providerId: provider,
    groupId: provider,
    accountEmail: email,
    displayName: provider,
    status: "available",
    planLabel: null,
    fetchedAt: new Date(at).toISOString(),
    windows: [{ id: "primary", label, usedPct: pct, resetsAt: new Date(now + day).toISOString() }],
  };
  usage.historyId = historyId(usage);
  return usage;
}
afterEach(() => vi.unstubAllEnvs());

it("combines OMP and the reader without mixing Codex accounts or treating unpriced tokens as free", ({
  onTestFinished,
}) => {
  const db = openDaemonDatabase({ path: ":memory:", modules: [planUsageSchema], logger });
  const dir = createTempDirSync("history-");
  onTestFinished(() => {
    db.close();
  });
  const path = join(dir, "agent.db");
  const source = new DatabaseSync(path);
  source.exec(`CREATE TABLE usage_history(provider,email,limit_id,label,window_label,used_fraction,recorded_at,resets_at);
    INSERT INTO usage_history VALUES ('openai-codex','A','secondary','7 days',NULL,0.18,${now - day},NULL),('openai-codex','b','primary','30 days',NULL,0.9,${now - day},NULL),('openai-codex','a','primary','7 days',NULL,0.22,${now},NULL);
    CREATE TABLE clients(install_id,hostname); INSERT INTO clients VALUES (1,'desk');
    CREATE TABLE client_usage(provider,install_id,model,recorded_at,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,cost_usd);
    INSERT INTO client_usage VALUES ('openai-codex',1,'model',${now},10,123,5,7,0),('cursor',1,'other',${now},1,2,3,4,5);`);
  source.close();
  const a = card("omp-codex", "a", "7 days", 22);
  const b = card("omp-codex", "b", "30 days", 95);
  savePlanSamples(db, [a, b], now);
  const result = readPlanHistory(db, path, a, now);
  expect(result.combinedAccounts).toBe(true);
  expect(result.limits.map((l) => l.points.map((p) => p.pct))).toEqual([[18, 22]]);
  expect(readPlanHistory(db, path, b, now).limits[0]?.points.map((p) => p.pct)).toEqual([90, 95]);
  expect(result.tokens).toEqual([
    {
      model: "model",
      at: now,
      host: "desk",
      input: 10,
      cached: 123,
      write: 5,
      output: 7,
      usd: null,
    },
  ]);
});

it("adds the reader’s local and nested replies once, resumes partial lines and skips its own broker reports", async ({
  onTestFinished,
}) => {
  const db = openDaemonDatabase({ path: ":memory:", modules: [planUsageSchema], logger });
  onTestFinished(() => db.close());
  const dir = createTempDirSync("plan-local-");
  const sessions = join(dir, "sessions");
  const nested = join(sessions, "project", "parent");
  mkdirSync(nested, { recursive: true });
  const path = join(dir, "agent.db");
  const source = new DatabaseSync(path);
  const reportAt = Date.now();
  source.exec(`CREATE TABLE clients(install_id,hostname);
    INSERT INTO clients VALUES (2,'remote');
    CREATE TABLE client_usage(provider,install_id,model,recorded_at,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,cost_usd);
    INSERT INTO client_usage VALUES ('anthropic',1,'opus',${reportAt},100,0,0,0,1),('anthropic',2,'opus',${reportAt},70,0,0,0,2);`);
  source.prepare("INSERT INTO clients VALUES (1,?)").run(hostname());
  source.close();
  const at = reportAt;
  const clock = new Date(at).toISOString();
  const reply = {
    provider: "anthropic",
    model: "opus",
    usage: { input: 100, output: 2, cacheRead: 40, cacheWrite: 5, cost: { total: 1 } },
  };
  const line = (id: string) =>
    JSON.stringify({
      type: "message",
      timestamp: clock,
      id,
      message: { ...reply, role: "assistant", timestamp: at, responseId: id },
    }) + "\n";
  const main = join(sessions, "project", "parent.jsonl");
  writeFileSync(main, line("first") + line("second").slice(0, 45));
  writeFileSync(
    join(nested, "sub.jsonl"),
    line("first") +
      line("child") +
      JSON.stringify({ type: "model_usage", id: "auto", timestamp: clock, ...reply }) +
      "\n",
  );
  const item = card("omp-claude", "work", "Claude 5 Hour", 12);
  const index = new LocalTokenIndex(db, logger);
  const coverage = await index.refresh(sessions, at);
  const first = readPlanHistory(db, path, item, at, coverage);
  expect(first.readerTokens).toBe("included");
  expect(first.combinedAccounts).toBe(false);
  expect(first.tokens).toHaveLength(2);
  expect(first.tokens.find((r) => r.host === hostname())).toMatchObject({
    input: 300,
    cached: 120,
    write: 15,
    output: 6,
    usd: 3,
  });
  expect(first.tokens.find((r) => r.host === "remote")?.input).toBe(70);
  appendFileSync(main, line("second").slice(45));
  const restart = new LocalTokenIndex(db, logger);
  const later = await restart.refresh(sessions, at + 300_000);
  expect(
    readPlanHistory(db, path, item, at + 300_000, later).tokens.find((r) => r.host === hostname())
      ?.input,
  ).toBe(400);
  expect(readPlanHistory(db, path, item, at, "indexing").tokens.map((r) => r.host)).toEqual([
    "remote",
  ]);
  expect(await index.refresh(join(dir, "missing"), at + 300_000)).toBe("unavailable");
});

it("finishes local indexing after the history sheet closes without another request", async ({
  onTestFinished,
}) => {
  const db = openDaemonDatabase({ path: ":memory:", modules: [planUsageSchema], logger });
  const dir = createTempDirSync("plan-resume-");
  const at = Date.now();
  writeFileSync(
    join(dir, "main.jsonl"),
    JSON.stringify({
      id: "reply",
      type: "message",
      timestamp: new Date(at).toISOString(),
      message: {
        timestamp: at,
        role: "assistant",
        provider: "anthropic",
        model: "opus",
        usage: { input: 17, cacheRead: 12, cacheWrite: 2, output: 3 },
      },
    }) + "\n",
  );
  // Force the first time slice to yield after stat, before indexing the message.
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(201);
  onTestFinished(() => {
    clock.mockRestore();
    db.close();
  });
  const index = new LocalTokenIndex(db, logger);
  expect(await index.refresh(dir, at)).toBe("indexing");
  clock.mockRestore();
  await vi.waitFor(() =>
    expect(db.read((sql) => sql.get("SELECT SUM(input) AS total FROM plan_usage_calls"))).toEqual({
      total: 17,
    }),
  );
  expect(await index.refresh(dir, at + 10_000)).toBe("included");
});

it("keeps the newest fresh Grok and short-limit samples, expires them and ignores stale replays", ({
  onTestFinished,
}) => {
  const db = openDaemonDatabase({ path: ":memory:", modules: [planUsageSchema], logger });
  onTestFinished(() => db.close());
  const short = card("omp-claude", "x", "Claude 5 Hour", 2);
  const weekly = card("omp-grok-build", "y", "Weekly credits", 3);
  savePlanSamples(db, [short, weekly], now);
  savePlanSamples(
    db,
    [
      card("omp-claude", "x", "Claude 5 Hour", 6, now + 300_000),
      card("omp-grok-build", "y", "Weekly credits", 8, now + 300_000),
    ],
    now + 300_000,
  );
  savePlanSamples(
    db,
    [
      weekly,
      { ...short, refreshError: "offline", fetchedAt: new Date(now + 600_000).toISOString() },
    ],
    now + 600_000,
  );
  expect(
    readPlanHistory(db, null, short, now + 600_000).limits[0]?.points.map((p) => p.pct),
  ).toEqual([2, 6]);
  expect(
    readPlanHistory(db, null, weekly, now + 8 * day).limits[0]?.points.map((p) => p.pct),
  ).toEqual([8]);
  expect(readPlanHistory(db, null, short, now + 8 * day).limits).toEqual([]);
  savePlanSamples(db, [], now + 63 * day);
  expect(db.read((sql) => sql.all("SELECT * FROM plan_usage_samples"))).toEqual([]);
});

it("captures each local Claude bucket even when full refreshes have backed off", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ now: now + 240_000 });
  const dir = createTempDirSync("plan-local-sample-");
  const database = openDaemonDatabase({ path: ":memory:", modules: [planUsageSchema], logger });
  const agentDbPath = join(dir, "agent.db");
  const source = new DatabaseSync(agentDbPath);
  source.exec(`CREATE TABLE cache(key TEXT PRIMARY KEY,value TEXT,expires_at INTEGER);
    CREATE TABLE auth_credentials(provider,data,identity_key,disabled_cause,updated_at);
    INSERT INTO auth_credentials VALUES ('anthropic','{"email":"x"}',NULL,NULL,1)`);
  const reply = (pct: number) => {
    const value = {
      provider: "anthropic",
      fetchedAt: Date.now(),
      metadata: { email: "x", source: "ratelimit-headers" },
      limits: [
        { id: "anthropic:5h", label: "Claude 5 Hour", amount: { usedFraction: pct / 100 } },
        { id: "anthropic:extra", label: "Extra", amount: { usedFraction: 0.1 } },
      ],
    };
    source
      .prepare("INSERT OR REPLACE INTO cache VALUES(?,?,?)")
      .run(
        "usage_cache:report:3:anthropic:default:oauth|email:x",
        JSON.stringify({ value, expiresAt: Date.now() - 1 }),
        0,
      );
  };
  const command = vi.fn(async () => ({ stdout: "", stderr: "" }));
  const readReports = vi.fn(async () => {
    throw new Error("provider offline");
  });
  const provider = new OmpQuotaProvider({
    logger,
    homeDir: dir,
    agentDbPath,
    database,
    usageCommandRunner: command,
    readReports,
  });
  const sample = vi.spyOn(provider, "sampleHistory");
  const service = new ProviderUsageService({ logger, fetchers: [provider] });
  onTestFinished(() => {
    service.dispose();
    vi.useRealTimers();
    database.close();
    source.close();
  });
  await service.listUsage();
  reply(6);
  await vi.advanceTimersByTimeAsync(60_000);
  await sample.mock.results[0]?.value;
  reply(8);
  await vi.advanceTimersByTimeAsync(240_000);
  reply(9);
  await vi.advanceTimersByTimeAsync(60_000);
  await sample.mock.results[1]?.value;
  const item = card("omp-claude", "x", "Claude 5 Hour", 0);
  const result = readPlanHistory(database, null, item, Date.now());
  expect(result.limits.map((l) => l.id)).toEqual(["anthropic:5h"]);
  expect(result.limits[0]?.points.map((p) => [p.at, p.pct])).toEqual([
    [now + 240_000, 6],
    [now + 540_000, 9],
  ]);
  expect(readReports).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledTimes(1);
  service.dispose();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(sample).toHaveBeenCalledTimes(2);
});

it("routes only known accounts to the reader and never refreshes on a history miss or outage", async ({
  onTestFinished,
}) => {
  vi.stubEnv("OMP_AUTH_BROKER_URL", "https://reader.invalid");
  const dir = createTempDirSync("plan-peer-");
  const item = card("omp-grok-build", "x", "Weekly", 34);
  const readUsage = vi.fn(async () => [item]);
  const readHistory = vi
    .fn()
    .mockResolvedValueOnce({ asOf: now, tokens: [], limits: [] })
    .mockRejectedValueOnce(new Error("reader offline"));
  const command = vi.fn();
  const fetcher = new OmpQuotaProvider({
    logger,
    homeDir: dir,
    usageCommandRunner: command,
    findBrokerHostUsage: () => ({ readHistory, readUsage }),
  });
  const service = new ProviderUsageService({ logger, fetchers: [fetcher] });
  onTestFinished(() => {
    service.dispose();
  });
  await expect(service.readHistory("missing")).rejects.toThrow("not available");
  await service.listUsage();
  await expect(service.readHistory(item.historyId!)).resolves.toMatchObject({ asOf: now });
  await expect(service.readHistory(item.historyId!)).rejects.toThrow("reader offline");
  expect(readUsage).toHaveBeenCalledTimes(1);
  expect(command).not.toHaveBeenCalled();
});
