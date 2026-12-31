import { createTempDirSync } from "../../test-utils/temp-dir.js";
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
