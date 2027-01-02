import { describe, expect, it } from "vitest";
import type { ProviderUsage } from "../../messages.js";
import type { RegisterToolFn } from "./fleet-control-tools.js";
import { registerPlanUsageTool } from "./plan-usage-tool.js";
import type { PaseoToolResult } from "./types.js";

function callTool(providers: ProviderUsage[], input: { provider?: string } = {}) {
  let call: ((input: unknown) => Promise<PaseoToolResult>) | undefined;
  const registerTool: RegisterToolFn = (_name, _config, handler) => {
    call = (value) => handler(value as never, {});
  };
  registerPlanUsageTool({
    registerTool,
    readPlanUsage: async () => ({ fetchedAt: new Date().toISOString(), providers }),
  });
  return call!(input).then(
    (result) =>
      result.structuredContent as { accounts: Record<string, unknown>[]; guidance?: string },
  );
}

const card = (overrides: Partial<ProviderUsage>): ProviderUsage => ({
  providerId: "omp-claude",
  groupId: "omp-claude",
  accountEmail: "someone@example.com",
  displayName: "Claude",
  status: "available",
  planLabel: "max",
  windows: [
    {
      id: "5h",
      label: "5 Hour",
      usedPct: 21.04,
      remainingPct: 78.96,
      resetsAt: "2026-12-28T12:00:00.000Z",
    },
  ],
  fetchedAt: new Date().toISOString(),
  ...overrides,
});
const codex = card({ providerId: "omp-codex", groupId: "omp-codex", displayName: "Codex" });

describe("fleet_plan_usage", () => {
  it("returns the wanted provider's limits without the full address", async () => {
    const result = await callTool([card({}), codex], { provider: "Anthropic" });
    expect(result.accounts).toEqual([
      {
        provider: "Claude",
        account: "so…@example.com",
        plan: "max",
        limits: [
          {
            name: "5 Hour",
            usedPercent: 21.04,
            leftPercent: 78.96,
            resetsAt: "2026-12-28T12:00:00.000Z",
          },
        ],
        readAt: expect.any(String),
        ageSeconds: 0,
        fresh: true,
      },
    ]);
  });

  it("never passes old numbers off as new", async () => {
    const fetchedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const { accounts } = await callTool([
      card({ fetchedAt, refreshError: "Anthropic is rate-limiting usage checks" }),
      card({ ...codex, fetchedAt: new Date(Date.now() - 40_000).toISOString() }),
    ]);
    expect(accounts[0]).toMatchObject({
      fresh: false,
      readAt: fetchedAt,
      ageSeconds: 1800,
      error: "Anthropic is rate-limiting usage checks",
    });
    expect(accounts[1]).toMatchObject({
      fresh: false,
      notFreshBecause: expect.stringContaining("cached plan reading"),
    });
  });

  it("reports an idle Claude reading and the actual hold separately", async () => {
    const fetchedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const checkAvailableAt = new Date(Date.now() + 3_517_000).toISOString();
    const { accounts } = await callTool([card({ fetchedAt, checkAvailableAt })]);
    expect(accounts[0]).toMatchObject({
      fresh: false,
      readAt: fetchedAt,
      checkAvailableAt,
      notFreshBecause: expect.stringContaining("Last Claude reading"),
    });
    expect(accounts[0]).not.toHaveProperty("error");
  });

  it("names the signed-in providers when the wanted one has no login", async () => {
    const signedOut = card({
      providerId: "kimi",
      groupId: undefined,
      displayName: "Kimi",
      status: "unavailable",
      windows: [],
    });
    const result = await callTool([codex, signedOut], { provider: "kimi" });
    expect(result).toEqual({
      accounts: [],
      guidance: 'No login for "kimi". Providers with a login: Codex.',
    });
  });

  it("reports that OMP could not be read instead of claiming there is no login", async () => {
    const omp = card({
      providerId: "omp",
      groupId: undefined,
      accountEmail: undefined,
      displayName: "OMP",
      status: "error",
      windows: [],
      error: 'Host "prod" unreachable',
    });
    const { accounts } = await callTool([omp], { provider: "claude" });
    expect(accounts).toEqual([
      expect.objectContaining({
        provider: "OMP",
        fresh: false,
        readAt: null,
        error: 'Host "prod" unreachable',
      }),
    ]);
  });
});
