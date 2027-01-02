import { execFile } from "node:child_process";
import { DatabaseSync as FixtureDatabase } from "node:sqlite";
import { createServer } from "node:http";
import { once } from "node:events";
import { OmpReportReader } from "./omp-reports.js";
import { ProviderUsageService } from "../service.js";
import { openDaemonDatabase } from "../../../server/database/index.js";
import { planUsageSchema } from "../history.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { OmpQuotaProvider, resolveActiveOmpCardIds } from "./omp.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("OmpQuotaProvider", () => {
  it("expands omp usage --json into Claude and Antigravity cards", async () => {
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        generatedAt: Date.now(),
        reports: [
          {
            provider: "anthropic",
            // OMP's last good report, served while Claude's usage endpoint returns 429.
            fetchedAt: Date.parse("2026-11-30T12:51:01.000Z"),
            limits: [
              {
                id: "anthropic:5h",
                label: "Claude 5 Hour",
                amount: { usedFraction: 0.12, unit: "percent" },
                window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + 3_600_000 },
              },
              {
                id: "anthropic:7d",
                label: "Claude 7 Day",
                amount: { usedFraction: 0.38, unit: "percent" },
                window: { id: "7d", label: "7 Day", resetsAt: Date.now() + 86_400_000 },
              },
            ],
            metadata: { email: "user@example.com", orgName: "Ambient" },
          },
          {
            provider: "google-antigravity",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "google-antigravity:google:default:daily",
                label: "Usage (Google)",
                amount: { usedFraction: 0, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
            ],
            metadata: { email: "user@example.com", projectId: "proj-1" },
          },
          {
            provider: "xai-oauth",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "xai-oauth:credits:1w",
                label: "SuperGrok Weekly Credits",
                amount: { usedFraction: 0.41, unit: "percent" },
                window: { id: "1w", label: "Weekly", resetsAt: Date.now() + 604_800_000 },
              },
            ],
            metadata: { billingKind: "unified", email: "user@example.com" },
          },
        ],
        accountsWithoutUsage: [{ provider: "cursor" }],
      }),
      // Prevent fallback SQLite reads during this unit test.
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
    });

    const usage = await provider.fetchUsage();
    expect(Array.isArray(usage)).toBe(true);
    if (!Array.isArray(usage)) {
      throw new Error("expected multi-provider usage cards");
    }
    const byId = Object.fromEntries(usage.map((card) => [card.providerId, card]));

    expect(byId["omp-claude"]).toMatchObject({
      providerId: "omp-claude",
      displayName: "Claude",
      status: "available",
      sourceLabel: "via OMP",
      fetchedAt: "2026-11-30T12:51:01.000Z",
    });
    expect(byId["omp-claude"]?.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "anthropic:5h", usedPct: 12 }),
        expect.objectContaining({ id: "anthropic:7d", usedPct: 38 }),
      ]),
    );
    expect(byId["omp-antigravity"]).toMatchObject({
      providerId: "omp-antigravity",
      displayName: "Antigravity",
      status: "available",
    });
    // xai-oauth (SuperGrok) is retired: no card is emitted for it.
    expect(byId["omp"]).toBeUndefined();
  });

  it("overrides OMP CLI Antigravity daily bars with Cloud Code weekly/5h summary", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(dbPath, "google-antigravity", {
      access: "agy-access-token",
      expires: Date.now() + 60_000,
      email: "user@example.com",
      projectId: "proj-1",
    });

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        groups: [
          {
            displayName: "Gemini Models",
            description: "Models within this group: Gemini Flash, Gemini Pro",
            buckets: [
              {
                bucketId: "gemini-weekly",
                displayName: "Weekly Limit",
                window: "weekly",
                resetTime: "2026-08-03T11:49:40Z",
                remainingFraction: 0.946,
              },
              {
                bucketId: "gemini-5h",
                displayName: "Five Hour Limit",
                window: "5h",
                resetTime: "2026-07-29T15:53:09Z",
                remainingFraction: 0.9869,
              },
            ],
          },
          {
            displayName: "Claude and GPT models",
            description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
            buckets: [
              {
                bucketId: "3p-weekly",
                displayName: "Weekly Limit",
                window: "weekly",
                resetTime: "2026-08-03T11:49:25Z",
                remainingFraction: 0.9877,
              },
              {
                bucketId: "3p-5h",
                displayName: "Five Hour Limit",
                window: "5h",
                remainingFraction: 1,
              },
            ],
          },
        ],
      }),
    );

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        generatedAt: Date.now(),
        reports: [
          {
            provider: "google-antigravity",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "google-antigravity:google:default:daily",
                label: "Usage (Google)",
                amount: { usedFraction: 0, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
              {
                id: "google-antigravity:openai:default:daily",
                label: "Usage (OpenAI)",
                amount: { usedFraction: 0, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
              {
                id: "google-antigravity:anthropic:default:daily",
                label: "Usage (Anthropic)",
                amount: { usedFraction: 0, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
            ],
            metadata: { email: "user@example.com", projectId: "proj-1" },
          },
        ],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];
    const antigravity = cards.find((card) => card.providerId === "omp-antigravity");
    expect(antigravity).toMatchObject({
      providerId: "omp-antigravity",
      displayName: "Antigravity",
      status: "available",
      sourceLabel: "via OMP",
      details: [{ id: "account_email", label: "Account", value: "user@example.com" }],
    });
    expect(antigravity?.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "gemini-weekly",
          label: "Gemini · Weekly",
          usedPct: expect.closeTo(5.4, 5),
        }),
        expect.objectContaining({
          id: "gemini-5h",
          label: "Gemini · 5 Hour",
          usedPct: expect.closeTo(1.31, 5),
        }),
        expect.objectContaining({
          id: "3p-weekly",
          label: "Claude/GPT · Weekly",
          usedPct: expect.closeTo(1.23, 5),
        }),
        expect.objectContaining({
          id: "3p-5h",
          label: "Claude/GPT · 5 Hour",
          usedPct: 0,
        }),
      ]),
    );
    expect(antigravity?.windows).toHaveLength(4);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("refreshes an expired google-antigravity token in memory and uses the direct quota summary", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(dbPath, "google-antigravity", {
      access: "agy-expired-access-token",
      refresh: "agy-refresh-token",
      expires: Date.now() - 60_000,
      email: "user@example.com",
      projectId: "proj-1",
    });

    const requestedUrls: string[] = [];
    const refreshBodies: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://oauth2.googleapis.com/token") {
        refreshBodies.push(String(init?.body));
        return jsonResponse({ access_token: "agy-fresh-access-token", expires_in: 3599 });
      }
      return jsonResponse({
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.946 },
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9869 },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.9877 },
              { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
            ],
          },
        ],
      });
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [] }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];
    const antigravity = cards.find((card) => card.providerId === "omp-antigravity");
    expect(antigravity).toMatchObject({
      providerId: "omp-antigravity",
      displayName: "Antigravity",
      status: "available",
    });
    expect(antigravity?.windows).toHaveLength(4);

    // The Google token endpoint was called exactly once, with the discovered
    // client pair and the OMP-stored refresh token.
    expect(
      requestedUrls.filter((url) => url === "https://oauth2.googleapis.com/token"),
    ).toHaveLength(1);
    expect(refreshBodies).toHaveLength(1);
    expect(refreshBodies[0]).toContain(
      "client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
    );
    expect(refreshBodies[0]).toContain("grant_type=refresh_token");
    expect(refreshBodies[0]).toContain("refresh_token=agy-refresh-token");
    // Rotating-token providers must never be touched.
    expect(
      requestedUrls.some((url) => url.includes("auth.x.ai") || url.includes("auth.openai.com")),
    ).toBe(false);
    expect(requestedUrls.some((url) => url.includes("platform.claude.com"))).toBe(false);
  });

  it("falls back to the CLI card when the google-antigravity refresh fails", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(dbPath, "google-antigravity", {
      access: "agy-expired-access-token",
      refresh: "agy-refresh-token",
      expires: Date.now() - 60_000,
      email: "user@example.com",
      projectId: "proj-1",
    });

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return new Response(null, { status: 404 });
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        generatedAt: Date.now(),
        reports: [
          {
            provider: "google-antigravity",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "google-antigravity:google:default:daily",
                label: "Usage (Google)",
                amount: { usedFraction: 0.1, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
              {
                id: "google-antigravity:openai:default:daily",
                label: "Usage (OpenAI)",
                amount: { usedFraction: 0.2, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
              {
                id: "google-antigravity:anthropic:default:daily",
                label: "Usage (Anthropic)",
                amount: { usedFraction: 0.3, unit: "percent" },
                window: { id: "daily", label: "Daily", resetsAt: Date.now() + 86_400_000 },
              },
            ],
            metadata: { email: "user@example.com", projectId: "proj-1" },
          },
        ],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];
    const antigravity = cards.find((card) => card.providerId === "omp-antigravity");
    expect(antigravity).toMatchObject({
      providerId: "omp-antigravity",
      displayName: "Antigravity",
      status: "available",
    });
    // CLI fallback shape: three short-window daily bars, not the 4-window summary.
    expect(antigravity?.windows).toHaveLength(3);
    expect(antigravity?.windows?.every((window) => window.id.endsWith(":daily"))).toBe(true);
    // One refresh attempt, then no direct summary fetch (token stayed unusable).
    expect(
      requestedUrls.filter((url) => url === "https://oauth2.googleapis.com/token"),
    ).toHaveLength(1);
    expect(requestedUrls.some((url) => url.includes("retrieveUserQuotaSummary"))).toBe(false);
  });

  it("does not repeat a Cursor login the CLI reports by email when the stored row has no email", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    // Cursor's Google logins store only an accountId; the CLI report names the same login
    // by email and by its row id (credentialId), never by accountId.
    await createOauthCredentialDb(dbPath, "cursor", {
      access: "cursor-access-token",
      accountId: "google-oauth2|user_ambient",
      expires: Date.now() + 60_000,
    });
    await createOauthCredentialDb(dbPath, "cursor", {
      access: "personal-access-token",
      email: "personal@example.com",
      expires: Date.now() + 60_000,
    });
    const fetchMock = vi.fn(async () =>
      jsonResponse({ planUsage: { totalSpend: 100, limit: 2000 } }),
    );

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        reports: [
          {
            provider: "cursor",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "cursor:usd:individual-auto",
                label: "Cursor Models",
                amount: { usedFraction: 0.01, unit: "percent" },
              },
            ],
            metadata: { email: "work@example.com", credentialId: 1 },
          },
        ],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = (Array.isArray(usage) ? usage : [usage]).filter(
      (card) => card.groupId === "omp-cursor",
    );

    expect(cards.map((card) => card.providerId).sort()).toEqual([
      "omp-cursor:personal@example.com",
      "omp-cursor:work@example.com",
    ]);
    // Only the login the CLI did not report falls back to the dashboard API.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to Cursor dashboard API using OMP-stored Cursor auth", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(dbPath, "cursor", {
      access: "cursor-access-token",
      expires: Date.now() + 60_000,
    });

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        billingCycleStart: "1784842681000",
        billingCycleEnd: "1787521081000",
        planUsage: {
          totalSpend: 423,
          remaining: 1577,
          limit: 2000,
        },
      }),
    );

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        generatedAt: Date.now(),
        reports: [],
        accountsWithoutUsage: [{ provider: "cursor" }],
      }),
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp-cursor",
      displayName: "Cursor",
      status: "available",
      sourceLabel: "via OMP",
      balances: [
        expect.objectContaining({
          id: "plan_usage",
          unit: "usd",
          used: 4.23,
          remaining: 15.77,
          limit: 20,
        }),
      ],
    });
  });

  it("ignores retired xai-oauth credentials instead of emitting a SuperGrok card", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(dbPath, "xai-oauth", {
      access: "xai-access-token",
      expires: Date.now() + 60_000,
      email: "user@example.com",
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [], accountsWithoutUsage: [] }),
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp",
      status: "unavailable",
    });
  });

  it("emits no card for a disabled MCP server OAuth login", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(
      dbPath,
      "mcp_oauth:profile:default:https://mcp.example.com/api/mcp",
      { access: "mcp-access-token", refresh: "mcp-refresh-token", expires: Date.now() - 60_000 },
      'oauth refresh failed: Error: MCP OAuth refresh failed: 400 {"error": "invalid_grant"}',
    );

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [], accountsWithoutUsage: [] }),
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp",
      status: "unavailable",
    });
  });

  it("is unavailable when OMP has no usage CLI output and no usable credentials", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createEmptyAuthDb(dbPath);

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [], accountsWithoutUsage: [] }),
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp",
      status: "unavailable",
    });
  });

  it("maps multiple accounts per provider from omp usage --json to distinct cards with groupId and accountEmail", async () => {
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        generatedAt: Date.now(),
        reports: [
          {
            provider: "cursor",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "cursor:usd:individual-auto",
                label: "Auto usage",
                amount: { used: 4.5, limit: 20, unit: "usd" },
              },
            ],
            metadata: { email: "alice@example.com" },
          },
          {
            provider: "cursor",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "cursor:usd:individual-auto",
                label: "Auto usage",
                amount: { used: 12.0, limit: 50, unit: "usd" },
              },
            ],
            metadata: { email: "bob@example.com" },
          },
        ],
      }),
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
    });

    const usage = await provider.fetchUsage();
    expect(Array.isArray(usage)).toBe(true);
    if (!Array.isArray(usage)) throw new Error("expected multi-account cards");

    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({
      providerId: "omp-cursor:alice@example.com",
      groupId: "omp-cursor",
      accountEmail: "alice@example.com",
      displayName: "Cursor",
      status: "available",
    });
    expect(usage[1]).toMatchObject({
      providerId: "omp-cursor:bob@example.com",
      groupId: "omp-cursor",
      accountEmail: "bob@example.com",
      displayName: "Cursor",
      status: "available",
    });
  });

  it("fetches multiple Grok Build accounts from agent.db and emits per-account cards", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");

    // Account 1: valid token
    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "grok_live_token_1",
      expires: Date.now() + 600_000,
      email: "alice@example.com",
      accountId: "acc-1",
    });

    // Account 2: expired token (refresh token present, but Paseo must never use it)
    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "grok_expired_token_2",
      refresh: "grok_refresh_token_2",
      expires: Date.now() - 60_000,
      email: "bob@example.com",
      accountId: "acc-2",
    });

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("https://cli-chat-proxy.grok.com/v1/billing?format=credits")) {
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (auth === "Bearer grok_live_token_1") {
          return jsonResponse({
            config: {
              creditUsagePercent: 30,
              isUnifiedBillingUser: true,
            },
          });
        }
      }
      return new Response(null, { status: 404 });
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [] }),
    });

    const usage = await provider.fetchUsage();
    expect(Array.isArray(usage)).toBe(true);
    if (!Array.isArray(usage)) throw new Error("expected multi-account cards");

    const cards = usage.sort((a, b) => (a.accountEmail ?? "").localeCompare(b.accountEmail ?? ""));
    expect(cards).toHaveLength(2);

    expect(cards[0]).toMatchObject({
      providerId: "omp-grok-build:alice@example.com",
      groupId: "omp-grok-build",
      accountEmail: "alice@example.com",
      displayName: "Grok Build",
      status: "available",
      windows: [expect.objectContaining({ id: "weekly_credits", usedPct: 30 })],
    });

    expect(cards[1]).toMatchObject({
      providerId: "omp-grok-build:bob@example.com",
      groupId: "omp-grok-build",
      accountEmail: "bob@example.com",
      displayName: "Grok Build",
      status: "unavailable",
      windows: [],
      error: "Token expired — re-authenticate in OMP",
    });

    // Paseo must never call OAuth token endpoints with OMP-stored refresh tokens.
    expect(requestedUrls.some((url) => url.includes("/oauth2/token"))).toBe(false);
    expect(requestedUrls.some((url) => url.includes("auth.openai.com"))).toBe(false);
    expect(requestedUrls.some((url) => url.includes("platform.claude.com"))).toBe(false);
  });

  it("asks OMP to refresh an expired Grok Build token before collecting usage", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "expired_token",
      refresh: "refresh_token",
      expires: Date.now() - 60_000,
      email: "build@example.com",
    });

    const commands: string[][] = [];
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: dbPath,
      readReports: async () => ({ reports: [] }),
      usageCommandRunner: async ({ args }) => {
        commands.push(args);
        if (args[0] === "token" && args[2] === "--list") {
          return { stdout: "1. build@example.com\n", stderr: "" };
        }
        if (args[0] === "token") {
          // Only the listed account number heals the credential.
          expect(args).toEqual(["token", "grok-build", "--account", "1"]);
          await updateOauthCredentialDb(dbPath, "grok-build", {
            access: "fresh_token",
            refresh: "rotated_refresh_token",
            expires: Date.now() + 600_000,
            email: "build@example.com",
          });
          return { stdout: "fresh_token", stderr: "" };
        }
        return { stdout: JSON.stringify({ reports: [] }), stderr: "" };
      },
      fetch: vi.fn(async (_input, init) => {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer fresh_token");
        return jsonResponse({
          config: {
            creditUsagePercent: 20,
            isUnifiedBillingUser: true,
          },
        });
      }) as unknown as typeof fetch,
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp-grok-build",
      status: "available",
      windows: [expect.objectContaining({ id: "weekly_credits", usedPct: 20 })],
    });
    expect(commands).toEqual([
      ["token", "grok-build", "--list"],
      ["token", "grok-build", "--account", "1"],
    ]);
  });

  it("refreshes the listed Grok Build account number when row order differs from stored order", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");
    const now = Date.now();
    // bob (fresh) sorts last in read order; alice (expired) sorts first, while
    // OMP lists alice as account 2. Refreshing by row index would hit bob (a
    // no-op read) and leave alice expired.
    await createOauthCredentialDb(
      dbPath,
      "grok-build",
      { access: "bob_token", expires: now + 600_000, email: "bob@example.com" },
      undefined,
      now - 1_000,
    );
    await createOauthCredentialDb(
      dbPath,
      "grok-build",
      {
        access: "alice_expired",
        refresh: "alice_refresh",
        expires: now - 60_000,
        email: "alice@example.com",
      },
      undefined,
      now,
    );

    const commands: string[][] = [];
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: dbPath,
      readReports: async () => ({ reports: [] }),
      usageCommandRunner: async ({ args }) => {
        commands.push(args);
        if (args[0] === "token" && args[2] === "--list") {
          return { stdout: "1. bob@example.com\n2. alice@example.com\n", stderr: "" };
        }
        if (args[0] === "token") {
          // alice is listed as account 2: only that number heals her credential.
          expect(args).toEqual(["token", "grok-build", "--account", "2"]);
          await updateOauthCredentialDb(
            dbPath,
            "grok-build",
            {
              access: "alice_fresh",
              refresh: "alice_rotated",
              expires: Date.now() + 600_000,
              email: "alice@example.com",
            },
            "alice@example.com",
          );
          return { stdout: "alice_fresh", stderr: "" };
        }
        return { stdout: JSON.stringify({ reports: [] }), stderr: "" };
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (String(input).includes("format=credits")) {
          if (auth === "Bearer alice_fresh") {
            return jsonResponse({ config: { creditUsagePercent: 10, isUnifiedBillingUser: true } });
          }
          if (auth === "Bearer bob_token") {
            return jsonResponse({ config: { creditUsagePercent: 40, isUnifiedBillingUser: true } });
          }
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });

    const usage = await provider.fetchUsage();
    expect(Array.isArray(usage)).toBe(true);
    if (!Array.isArray(usage)) throw new Error("expected multi-account cards");
    const byId = Object.fromEntries(usage.map((card) => [card.providerId, card]));
    expect(byId["omp-grok-build:alice@example.com"]).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ usedPct: 10 })],
    });
    expect(byId["omp-grok-build:bob@example.com"]).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ usedPct: 40 })],
    });
    expect(commands).toEqual([
      ["token", "grok-build", "--list"],
      ["token", "grok-build", "--account", "2"],
    ]);
  });

  it("reports usage for broker-backed Grok Build accounts with no agent.db rows", async () => {
    // The omp-grok-build plugin logs in via device OAuth; on broker-backed hosts
    // omp materializes those accounts without storing agent.db rows. Paseo must
    // still resolve a live token per listed number and show usage.
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
      usageCommandRunner: async ({ args }) => {
        if (args[0] === "token" && args[2] === "--list") {
          return { stdout: "1. broker@example.com\n", stderr: "" };
        }
        if (args[0] === "token") {
          expect(args).toEqual(["token", "grok-build", "--account", "1"]);
          return { stdout: "broker_live_token\n", stderr: "" };
        }
        return { stdout: JSON.stringify({ reports: [] }), stderr: "" };
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (String(input).includes("format=credits") && auth === "Bearer broker_live_token") {
          return jsonResponse({ config: { creditUsagePercent: 33, isUnifiedBillingUser: true } });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp-grok-build",
      groupId: "omp-grok-build",
      accountEmail: "broker@example.com",
      displayName: "Grok Build",
      status: "available",
      windows: [expect.objectContaining({ id: "weekly_credits", usedPct: 33 })],
    });
  });

  it("asks for re-authentication when a listed Grok Build token cannot be materialized", async () => {
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
      usageCommandRunner: async ({ args }) => {
        if (args[0] === "token" && args[2] === "--list") {
          return { stdout: "1. broker@example.com\n", stderr: "" };
        }
        if (args[0] === "token") {
          throw new Error("broker unreachable");
        }
        return { stdout: JSON.stringify({ reports: [] }), stderr: "" };
      },
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp-grok-build",
      accountEmail: "broker@example.com",
      status: "unavailable",
      error: "Token expired — re-authenticate in OMP",
    });
  });

  it("treats a missing creditUsagePercent on a valid credits config as 0% used", async () => {
    // proto3 JSON omits zero-valued scalars: the backend drops the field when
    // weekly usage is 0 (confirmed against the open-source CLI's billing
    // extension and local billing logs: 19% in July, field absent at 0%).
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
      usageCommandRunner: async ({ args }) => {
        if (args[0] === "token" && args[2] === "--list") {
          return { stdout: "1. zero@example.com\n", stderr: "" };
        }
        if (args[0] === "token") {
          return { stdout: "zero_live_token\n", stderr: "" };
        }
        return { stdout: JSON.stringify({ reports: [] }), stderr: "" };
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (String(input).includes("format=credits") && auth === "Bearer zero_live_token") {
          return jsonResponse({
            config: {
              currentPeriod: {
                type: "USAGE_PERIOD_TYPE_WEEKLY",
                start: "2026-09-08T17:56:58.122Z",
                end: "2026-09-15T17:56:58.122Z",
              },
              onDemandCap: { val: 0 },
              onDemandUsed: { val: 0 },
              prepaidBalance: { val: 0 },
              isUnifiedBillingUser: true,
            },
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });

    await expect(provider.fetchUsage()).resolves.toMatchObject({
      providerId: "omp-grok-build",
      accountEmail: "zero@example.com",
      status: "available",
      windows: [
        expect.objectContaining({
          id: "weekly_credits",
          usedPct: 0,
          resetsAt: "2026-09-15T17:56:58.122Z",
        }),
      ],
    });
  });

  it("isolates account failures so failed accounts show error while valid accounts succeed", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");

    // Account 1: valid
    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "grok_good_token",
      expires: Date.now() + 600_000,
      email: "good@example.com",
    });

    // Account 2: expired without refresh token -> unavailable
    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "grok_bad_token",
      expires: Date.now() - 60_000,
      email: "bad@example.com",
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("https://cli-chat-proxy.grok.com/v1/billing?format=credits")) {
        return jsonResponse({
          config: {
            creditUsagePercent: 50,
            isUnifiedBillingUser: true,
          },
        });
      }
      return new Response(null, { status: 404 });
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [] }),
    });

    const usage = await provider.fetchUsage();
    expect(Array.isArray(usage)).toBe(true);
    if (!Array.isArray(usage)) throw new Error("expected multi-account cards");

    expect(usage).toHaveLength(2);
    const good = usage.find((c) => c.accountEmail === "good@example.com");
    const bad = usage.find((c) => c.accountEmail === "bad@example.com");

    expect(good).toMatchObject({
      providerId: "omp-grok-build:good@example.com",
      status: "available",
      windows: [expect.objectContaining({ usedPct: 50 })],
    });
    expect(bad).toMatchObject({
      providerId: "omp-grok-build:bad@example.com",
      status: "unavailable",
      windows: [],
      error: "Token expired — re-authenticate in OMP",
    });
  });

  it("never calls OAuth token endpoints when OMP-stored tokens are expired", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");

    // Every provider with a refresh-capable credential: expired, refresh token present.
    await createOauthCredentialDb(dbPath, "xai-oauth", {
      access: "xai_expired",
      refresh: "xai_refresh",
      expires: Date.now() - 60_000,
      email: "super@example.com",
    });
    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "grok_expired",
      refresh: "grok_refresh",
      expires: Date.now() - 60_000,
      email: "build@example.com",
    });
    await createOauthCredentialDb(dbPath, "openai-codex", {
      access: "codex_expired",
      refresh: "codex_refresh",
      expires: Date.now() - 60_000,
      email: "codex@example.com",
    });
    await createOauthCredentialDb(dbPath, "anthropic", {
      access: "claude_expired",
      refresh: "claude_refresh",
      expires: Date.now() - 60_000,
      email: "claude@example.com",
    });

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(null, { status: 404 });
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({ reports: [], accountsWithoutUsage: [] }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];

    const byId = Object.fromEntries(cards.map((card) => [card.providerId, card]));
    // xai-oauth (SuperGrok) is retired: its credential is ignored, never refreshed.
    expect(byId["omp"]).toBeUndefined();
    expect(byId["omp-grok-build"]).toMatchObject({
      status: "unavailable",
      error: "Token expired — re-authenticate in OMP",
    });

    // No OAuth token endpoint may be called with OMP-stored refresh tokens.
    expect(
      requestedUrls.some((url) => url.includes("auth.x.ai") || url.includes("auth.openai.com")),
    ).toBe(false);
    expect(requestedUrls.some((url) => url.includes("platform.claude.com"))).toBe(false);
  });

  it("asks for re-authentication when the CLI also reports an auth failure", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");

    await createOauthCredentialDb(dbPath, "grok-build", {
      access: "grok_expired",
      refresh: "grok_refresh",
      expires: Date.now() - 60_000,
      email: "build@example.com",
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        reports: [],
        accountsWithoutUsage: [{ provider: "grok-build", error: "refresh failed: invalid_grant" }],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];

    expect(cards[0]).toMatchObject({
      providerId: "omp-grok-build",
      status: "unavailable",
      error: "Token expired — re-authenticate in OMP",
    });
  });

  it("emits unavailable cards for disabled accounts without using their tokens", async () => {
    if (!(await canRunSqlite3())) return;

    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "agent.db");

    // Disabled grok-build: valid token + refresh token, but OMP disabled the row
    // after its own refresh hit a revoked token. The token must never be used.
    await createOauthCredentialDb(
      dbPath,
      "grok-build",
      {
        access: "grok_disabled_token",
        refresh: "grok_disabled_refresh",
        expires: Date.now() + 600_000,
        email: "build@example.com",
      },
      "refresh token revoked",
    );
    // Disabled anthropic: no direct-API fetcher exists, but the card must still surface.
    await createOauthCredentialDb(
      dbPath,
      "anthropic",
      {
        access: "claude_disabled_token",
        refresh: "claude_disabled_refresh",
        expires: Date.now() + 600_000,
        email: "claude@example.com",
      },
      "user revoked",
    );
    // Disabled cursor WITH a CLI report: the CLI card wins (stay as-is).
    await createOauthCredentialDb(
      dbPath,
      "cursor",
      {
        access: "cursor_disabled_token",
        expires: Date.now() + 600_000,
        email: "cursor@example.com",
      },
      "test disabled",
    );

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(null, { status: 404 });
    });

    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      fetch: fetchMock as unknown as typeof fetch,
      agentDbPath: dbPath,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        generatedAt: Date.now(),
        reports: [
          {
            provider: "cursor",
            fetchedAt: Date.now(),
            limits: [
              {
                id: "cursor:usd:individual-auto",
                label: "Auto usage",
                amount: { used: 4.5, limit: 20, unit: "usd" },
              },
            ],
            metadata: { email: "cursor@example.com" },
          },
        ],
        accountsWithoutUsage: [],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];
    const byId = Object.fromEntries(cards.map((card) => [card.providerId, card]));

    expect(byId["omp-grok-build"]).toMatchObject({
      providerId: "omp-grok-build",
      status: "unavailable",
      error: "Account disabled in OMP — re-authenticate (refresh token revoked)",
    });
    expect(byId["omp-claude"]).toMatchObject({
      providerId: "omp-claude",
      status: "unavailable",
      error: "Account disabled in OMP — re-authenticate (user revoked)",
    });
    // CLI-covered disabled account keeps its CLI card.
    expect(byId["omp-cursor"]).toMatchObject({
      providerId: "omp-cursor",
      status: "available",
      windows: [
        expect.objectContaining({
          id: "cursor:usd:individual-auto",
          usedPct: expect.closeTo(22.5, 5),
        }),
      ],
    });

    // No billing or OAuth token endpoint may be called for disabled accounts.
    expect(requestedUrls).toEqual([]);
  });
});

describe("OmpQuotaProvider logins", () => {
  const claudeReport = (fetchedAt: number) => ({
    provider: "anthropic",
    fetchedAt,
    limits: [{ id: "anthropic:5h", label: "Claude 5 Hour", amount: { usedFraction: 0.2 } }],
    metadata: { email: "claude@example.com" },
  });
  const idsOf = (usage: unknown) =>
    (Array.isArray(usage) ? usage : [usage]).map((card) => card.providerId);

  function setup(input: {
    brokerUrl?: string;
    output: () => unknown;
    findBrokerHostUsage?: ConstructorParameters<typeof OmpQuotaProvider>[0]["findBrokerHostUsage"];
  }) {
    const dir = mkdtempSync(join(tmpdir(), "omp-usage-logins-"));
    tempDirs.push(dir);
    if (input.brokerUrl) {
      writeFileSync(join(dir, "config.yml"), `auth:\n  broker:\n    url: ${input.brokerUrl}\n`);
    }
    const commands: string[] = [];
    const requestedUrls: string[] = [];
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      agentDbPath: join(dir, "agent.db"),
      findBrokerHostUsage: input.findBrokerHostUsage,
      fetch: (async (url: RequestInfo | URL) => {
        requestedUrls.push(String(url));
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
      readReports: async () => input.output(),
      usageCommandRunner: async ({ args }) => {
        commands.push(args.join(" "));
        return { stdout: "", stderr: "" };
      },
    });
    return { provider, dbPath: join(dir, "agent.db"), commands, requestedUrls };
  }

  const antigravityLogin = {
    access: "old_access",
    refresh: "old_refresh",
    expires: 1,
    email: "agy@example.com",
  };

  it("shows no card for a login the user signed out or replaced", async () => {
    if (!(await canRunSqlite3())) return;
    const { provider, dbPath, requestedUrls } = setup({
      output: () => ({ reports: [claudeReport(Date.now())] }),
    });
    await createOauthCredentialDb(
      dbPath,
      "google-antigravity",
      antigravityLogin,
      "logged out by user",
    );
    await createOauthCredentialDb(
      dbPath,
      "antigravity-cli",
      antigravityLogin,
      "logged out by user",
    );
    await createOauthCredentialDb(
      dbPath,
      "anthropic",
      { ...antigravityLogin, email: "claude@example.com" },
      "replaced by credential 23",
    );

    expect(idsOf(await provider.fetchUsage())).toEqual(["omp-claude"]);
    expect(requestedUrls).toEqual([]);
  });

  it("does not fall back to a local CLI or stale credentials when the broker peer is missing", async () => {
    const { provider, commands, requestedUrls } = setup({
      brokerUrl: "http://broker.example.com:8770",
      output: () => ({ reports: [claudeReport(Date.now())] }),
    });
    await expect(provider.fetchUsage({ fresh: true })).rejects.toThrow("No plan usage reader");
    expect(commands).toEqual([]);
    expect(requestedUrls).toEqual([]);
  });

  it("takes the broker host's cards without running omp, and fails with it instead of asking itself", async () => {
    let down = false;
    const asked: string[] = [];
    const card = { displayName: "Claude", status: "available", planLabel: null, windows: [] };
    const { provider, commands } = setup({
      brokerUrl: "http://broker.example.com:8770",
      output: () => ({ reports: [] }),
      findBrokerHostUsage: (host) => ({
        readUsage: async ({ fresh }) => {
          asked.push(`${host} fresh=${fresh}`);
          if (down) throw new Error('Host "prod" unreachable');
          return [
            { ...card, providerId: "omp-claude", groupId: "omp-claude", refreshing: true },
            { ...card, providerId: "claude" },
          ] as never;
        },
      }),
    });

    // Only the broker's accounts; prod's own native Claude login is not this host's.
    expect(await provider.fetchUsage({ fresh: true })).toEqual([
      { ...card, providerId: "omp-claude", groupId: "omp-claude" },
    ]);
    down = true;
    await expect(provider.fetchUsage()).rejects.toThrow('Host "prod" unreachable');
    expect(asked).toEqual(["broker.example.com fresh=true", "broker.example.com fresh=false"]);
    expect(commands).toEqual([]);
  });

  it("does not invent a rate limit from the age or absence of a reading", async () => {
    const at = Date.now() - 216 * 60_000;
    const login = { provider: "anthropic", email: "claude@example.com" };
    let output = { reports: [claudeReport(at)], accountsWithoutUsage: [login] };
    const { provider, commands } = setup({ output: () => output });
    const old = await provider.fetchUsage({ fresh: true });
    expect(old).toMatchObject({ fetchedAt: new Date(at).toISOString(), status: "available" });
    expect(old).not.toHaveProperty("refreshError");
    expect(old).not.toHaveProperty("nextRefreshAt");
    output = { reports: [], accountsWithoutUsage: [login] };
    expect(await provider.fetchUsage()).toMatchObject({
      status: "unavailable",
      error: "No usage reading yet",
    });
    expect(commands.every((command) => command.startsWith("token grok-build"))).toBe(true);
  });

  it("scopes other plans at the broker before collection, including forced invalidation", async () => {
    const logger = createTestLogger();
    const dir = mkdtempSync(join(tmpdir(), "omp-scoped-"));
    tempDirs.push(dir);
    const path = join(dir, "agent.db");
    await createOauthCredentialDb(path, "openai-codex", {
      email: "test@example.com",
      access: "fixture",
    });
    const hits: string[] = [];
    const reports = new OmpReportReader({
      home: dir,
      logger,
      broker: async () => ({ url: "http://broker.invalid", token: "fixture" }),
      fetch: async (url, init) => {
        hits.push(`${init?.method} ${String(url)}`);
        return jsonResponse({
          reports: [
            {
              provider: "openai-codex",
              fetchedAt: Date.now(),
              metadata: { email: "test@example.com" },
              limits: [{ id: "weekly", amount: { usedFraction: 0.15 } }],
            },
          ],
        });
      },
    });
    const provider = new OmpQuotaProvider({
      homeDir: dir,
      agentDbPath: path,
      logger,
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: reports.read.bind(reports),
    });
    await provider.fetchUsage();
    const card = await provider.fetchUsage({ fresh: true });
    expect(card).toMatchObject({
      providerId: "omp-codex",
      windows: [{ id: "weekly", usedPct: 15 }],
    });
    expect(hits).toEqual([
      "GET http://broker.invalid/v1/usage?provider=openai-codex",
      "POST http://broker.invalid/v1/usage/stale?provider=openai-codex",
      "GET http://broker.invalid/v1/usage?provider=openai-codex",
    ]);
  });

  it("samples headers passively, shares stale opens, honors a broker 429 across restarts and records only observation times", async ({
    onTestFinished,
  }) => {
    const logger = createTestLogger();
    const dir = mkdtempSync(join(tmpdir(), "omp-header-"));
    tempDirs.push(dir);
    const path = join(dir, "agent.db");
    const identity = { email: "test@example.com", orgId: "work", accountId: "account" };
    await createOauthCredentialDb(path, "anthropic", { ...identity, access: "fixture" });
    const sql = new FixtureDatabase(path);
    const database = openDaemonDatabase({ path: ":memory:", modules: [planUsageSchema], logger });
    sql.exec("CREATE TABLE cache(key TEXT PRIMARY KEY,value TEXT,expires_at INTEGER)");
    const save = sql.prepare("INSERT OR REPLACE INTO cache VALUES(?,?,?)");
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const throttle = "usage_cache:usage-throttle:3:anthropic:default";
    const writeHeader = (at: number, weekly: number, orgId = "work") => {
      const report = {
        provider: "anthropic",
        fetchedAt: at,
        metadata: { ...identity, orgId, source: "ratelimit-headers", headersUpdatedAt: at },
        limits: [
          {
            id: "anthropic:5h",
            label: "Claude 5 Hour",
            amount: { usedFraction: 0.08 },
            window: { resetsAt: at + 18_000_000 },
          },
          {
            id: "anthropic:7d",
            label: "Claude 7 Day",
            amount: { usedFraction: weekly },
            window: { resetsAt: at + 604_800_000 },
          },
          { id: "anthropic:7d:fable", label: "Fable", amount: { usedFraction: 0.33 } },
        ],
      };
      save.run(
        `usage_cache:report:3:anthropic:default:oauth|org:${orgId}`,
        JSON.stringify({ value: report, expiresAt: at - 1 }),
        Math.floor((at + 86_400_000) / 1000),
      );
      return report;
    };
    const hits: string[] = [];
    let until = 0;
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      if (hits.length === 1) {
        until = now + 3_517_000;
        save.run(
          throttle,
          JSON.stringify({ value: null, expiresAt: until }),
          Math.floor(until / 1000),
        );
        res.end(JSON.stringify({ reports: [] }));
        return;
      }
      const report = writeHeader(now, 0.71);
      report.limits.push({
        id: "anthropic:7d:opus",
        label: "Opus",
        amount: { usedFraction: 0.42 },
      });
      res.end(JSON.stringify({ reports: [report] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test server");
    const url = `http://127.0.0.1:${address.port}`;
    const commands: string[] = [];
    function reader() {
      const reports = new OmpReportReader({
        home: dir,
        fetch,
        logger,
        broker: async () => ({ url, token: "fixture" }),
      });
      const provider = new OmpQuotaProvider({
        logger,
        database,
        agentDbPath: path,
        homeDir: dir,
        readReports: reports.read.bind(reports),
        usageCommandRunner: async ({ args }) => {
          commands.push(args.join(" "));
          return { stdout: "", stderr: "" };
        },
      });
      return new ProviderUsageService({ logger, fetchers: [provider] });
    }
    let service = reader();
    onTestFinished(() => {
      clock.mockRestore();
      service.dispose();
      server.close();
      server.closeAllConnections();
      sql.close();
      database.close();
    });
    writeHeader(now, 0.92);
    writeHeader(now + 1000, 0.01, "other");
    service.notifyClientConnected();
    const first = (await service.listUsage()).providers[0]!;
    expect(first.windows.map((w) => w.usedPct)).toEqual([8, 92, 33]);
    expect(first.headroomTone).toBe("low");
    const open = async () => (await service.readUsage({ fresh: true })).providers[0]!;
    const passive = async () => (await service.readUsage({ fresh: false })).providers[0]!;
    await open();
    now += 300_001;
    writeHeader(now, 0.94);
    expect((await passive()).windows[1]?.usedPct).toBe(94);
    const last = now;
    now += 15 * 60_000;
    await open();
    now += 3 * 3_600_000;
    service.notifyClientConnected();
    expect((await passive()).fetchedAt).toBe(new Date(last).toISOString());
    expect(hits).toEqual([]);
    const peer = () =>
      setup({
        brokerUrl: "http://reader.example.com:8770",
        output: () => ({ reports: [] }),
        findBrokerHostUsage: () => ({
          readUsage: async (options) => (await service.readUsage(options)).providers,
        }),
      }).provider;
    const peers = [peer(), peer()];
    const [a, b] = await Promise.all(
      peers.map(async (client) => {
        const cards = await client.fetchUsage({ fresh: true });
        if (!Array.isArray(cards)) throw new Error("Expected broker cards");
        return cards[0]!;
      }),
    );
    expect(hits).toEqual(["GET /v1/usage?provider=anthropic"]);
    for (const card of [a, b]) {
      expect(card.checkAvailableAt).toBe(new Date(until).toISOString());
      expect(card.nextRefreshAt).toBeUndefined();
      expect(card.fetchedAt).toBe(new Date(last).toISOString());
    }
    service.dispose();
    service = reader();
    expect((await open()).checkAvailableAt).toBe(new Date(until).toISOString());
    now += 300_001;
    writeHeader(now, 0.96);
    const held = await passive();
    expect(held.windows[1]?.usedPct).toBe(96);
    expect(held.refreshError).toBeUndefined();
    expect(held.checkAvailableAt).toBe(new Date(until).toISOString());
    const history = database.read((db) =>
      db.all<{ at: number }>(
        "SELECT at FROM plan_usage_samples WHERE id='anthropic:5h' ORDER BY at",
      ),
    );
    expect(history.map((row) => row.at)).toEqual([start, last, now]);
    now = until - 1;
    await open();
    now++;
    await passive();
    expect(hits).toHaveLength(1);
    const success = await open();
    expect(success.checkAvailableAt).toBeUndefined();
    expect(success.windows.map((w) => w.usedPct)).toEqual([8, 71, 33, 42]);
    await open();
    expect(hits).toEqual(Array(2).fill("GET /v1/usage?provider=anthropic"));
    expect(commands.every((cmd) => cmd === "token grok-build --list")).toBe(true);
  });
});

// Saved Claude resets. Every test mocks the omp CLI: spending a reset for real forfeits it.
describe("OmpQuotaProvider saved Claude resets", () => {
  const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const resetCredits = () => ({
    availableCount: 3,
    redeemableCount: 1,
    nextCreditId: "full-reset-2611",
    eligible: true,
    credits: [
      {
        id: "full-reset-2611",
        title: "One full limit reset (November 2026)",
        program: "cedar_ember",
        remainingCount: 1,
        usable: true,
        clears: ["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"],
        expiresAt: future(21),
        status: "available",
      },
      {
        id: "launch-2610-fable",
        title: "New model launch: one Fable reset",
        program: "cedar_ember",
        remainingCount: 1,
        usable: false,
        clears: ["anthropic:5h", "anthropic:7d:fable"],
        expiresAt: future(110),
        status: "unavailable",
      },
      {
        id: "launch-2610-fable-6mo",
        title: "New model launch: one more Fable reset at 6 months' tenure",
        program: "cedar_ember",
        remainingCount: 1,
        usable: false,
        clears: ["anthropic:5h", "anthropic:7d:fable"],
        expiresAt: future(110),
        status: "unavailable",
      },
    ],
  });
  const listing = (nextCreditId: string, usable = true) => ({
    generatedAt: Date.now(),
    accounts: [
      {
        provider: "anthropic",
        credentialId: 19,
        email: "user@example.com",
        nextCreditId,
        credits: [{ id: nextCreditId, usable, remainingCount: 1 }],
      },
    ],
  });
  const claudeCard = {
    providerId: "omp-claude",
    groupId: "omp-claude",
    accountEmail: "user@example.com",
    displayName: "Claude",
    status: "available" as const,
    planLabel: null,
    windows: [],
  };

  function createProvider(runner: (args: string[]) => { stdout: string } | Error) {
    const calls: string[][] = [];
    const homeDir = mkdtempSync(join(tmpdir(), "paseo-omp-resets-"));
    tempDirs.push(homeDir);
    const provider = new OmpQuotaProvider({
      logger: createTestLogger(),
      homeDir,
      fetch: async () => {
        throw new Error("no network in tests");
      },
      readReports: async () => {
        const result = runner(["usage", "--json"]);
        if (result instanceof Error) throw result;
        return JSON.parse(result.stdout);
      },
      usageCommandRunner: async ({ args }) => {
        calls.push(args);
        const result = runner(args);
        if (result instanceof Error) throw result;
        return { stdout: result.stdout, stderr: "" };
      },
    });
    return { provider, calls };
  }

  it("groups the Claude report's saved resets into a Fable option and a full option", async () => {
    const { provider } = createProvider((args) =>
      args[0] === "usage" && args[1] === "--json"
        ? {
            stdout: JSON.stringify({
              reports: [
                {
                  provider: "anthropic",
                  limits: [
                    {
                      id: "anthropic:5h",
                      label: "Claude 5 Hour",
                      amount: { usedFraction: 0.04, unit: "percent" },
                    },
                  ],
                  metadata: { email: "user@example.com" },
                  resetCredits: resetCredits(),
                },
              ],
            }),
          }
        : { stdout: "" },
    );

    const result = await provider.fetchUsage();
    const cards = Array.isArray(result) ? result : [result];
    const claude = cards.find((card) => card.groupId === "omp-claude");

    expect(claude?.resetCredits).toEqual({
      availableCount: 3,
      options: [
        expect.objectContaining({
          kind: "fable",
          creditId: "launch-2610-fable",
          availableCount: 2,
          redeemable: false,
        }),
        expect.objectContaining({
          kind: "full",
          creditId: "full-reset-2611",
          availableCount: 1,
          redeemable: true,
        }),
      ],
    });
  });

  it("spends through omp only after confirming the grant is still Claude's next one", async () => {
    const { provider, calls } = createProvider((args) =>
      args.includes("--json")
        ? { stdout: JSON.stringify(listing("full-reset-2611")) }
        : { stdout: "Reset spent: limits refilled\n" },
    );

    const result = await provider.redeemResetCredit({
      card: claudeCard,
      creditId: "full-reset-2611",
    });

    expect(result).toEqual({
      redeemed: true,
      message: "Reset spent: limits refilled",
      error: null,
    });
    expect(calls).toEqual([
      ["usage", "reset", "--provider", "anthropic", "--json"],
      ["usage", "reset", "anthropic/19"],
    ]);
  });

  it("spends nothing when Claude's next grant is not the one the user confirmed", async () => {
    const { provider, calls } = createProvider(() => ({
      stdout: JSON.stringify(listing("launch-2610-fable")),
    }));

    const result = await provider.redeemResetCredit({
      card: claudeCard,
      creditId: "full-reset-2611",
    });

    expect(result.redeemed).toBe(false);
    expect(calls).toEqual([["usage", "reset", "--provider", "anthropic", "--json"]]);
  });

  it("spends nothing when the next grant is not usable", async () => {
    const { provider, calls } = createProvider(() => ({
      stdout: JSON.stringify(listing("full-reset-2611", false)),
    }));

    const result = await provider.redeemResetCredit({
      card: claudeCard,
      creditId: "full-reset-2611",
    });

    expect(result.redeemed).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("reports OMP's refusal and never retries a failed spend", async () => {
    const { provider, calls } = createProvider((args) => {
      if (args.includes("--json")) return { stdout: JSON.stringify(listing("full-reset-2611")) };
      return Object.assign(new Error("Command failed"), {
        stderr: "\u001b[31mClaude is cooling down resets; try again later.\u001b[39m\n",
      });
    });

    const result = await provider.redeemResetCredit({
      card: claudeCard,
      creditId: "full-reset-2611",
    });

    expect(result).toEqual({
      redeemed: false,
      message: null,
      error: "Claude is cooling down resets; try again later.",
    });
    expect(calls.filter((args) => args.includes("anthropic/19"))).toHaveLength(1);
  });
});

describe("resolveActiveOmpCardIds", () => {
  it("picks the greatest lastUsedAtMs per provider", () => {
    const stickyRows = [
      {
        key: "session:sticky:google-antigravity:session-1",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 1000 }),
      },
      {
        key: "session:sticky:google-antigravity:session-2",
        value: JSON.stringify({ credentialId: 2, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:sticky:google-antigravity:session-3",
        value: JSON.stringify({ credentialId: 3, lastUsedAtMs: 3000 }),
      },
      {
        key: "session:sticky:cursor:session-4",
        value: JSON.stringify({ credentialId: 4, lastUsedAtMs: 2000 }),
      },
    ];
    const credentialRows = [
      { id: 1, provider: "google-antigravity", data: JSON.stringify({ email: "old@example.com" }) },
      {
        id: 2,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "active@example.com" }),
      },
      { id: 3, provider: "google-antigravity", data: JSON.stringify({ email: "mid@example.com" }) },
      { id: 4, provider: "cursor", data: JSON.stringify({ email: "cursor@example.com" }) },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => true);
    expect(active).toEqual(
      new Set(["omp-antigravity:active@example.com", "omp-cursor:cursor@example.com"]),
    );
  });

  it("breaks ties deterministically by keeping the first encountered row", () => {
    const stickyRows = [
      {
        key: "session:sticky:google-antigravity:session-1",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:sticky:google-antigravity:session-2",
        value: JSON.stringify({ credentialId: 2, lastUsedAtMs: 5000 }),
      },
    ];
    const credentialRows = [
      {
        id: 1,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "first@example.com" }),
      },
      {
        id: 2,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "second@example.com" }),
      },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => true);
    expect(active).toEqual(new Set(["omp-antigravity:first@example.com"]));
  });

  it("ignores tombstoned or empty sticky values", () => {
    const stickyRows = [
      { key: "session:sticky:google-antigravity:session-1", value: "" },
      {
        key: "session:sticky:google-antigravity:session-2",
        value: JSON.stringify({ credentialId: 2, lastUsedAtMs: 1000 }),
      },
    ];
    const credentialRows = [
      {
        id: 2,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "user@example.com" }),
      },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => true);
    expect(active).toEqual(new Set(["omp-antigravity:user@example.com"]));
  });

  it("ignores malformed JSON in sticky value and credential data", () => {
    const stickyRows = [
      { key: "session:sticky:google-antigravity:session-1", value: "not-json" },
      {
        key: "session:sticky:cursor:session-2",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 1000 }),
      },
      {
        key: "session:sticky:grok-build:session-3",
        value: JSON.stringify({ credentialId: 2, lastUsedAtMs: 1000 }),
      },
    ];
    const credentialRows = [
      { id: 1, provider: "cursor", data: "malformed-cred-data" },
      { id: 2, provider: "grok-build", data: JSON.stringify({ email: "grok@example.com" }) },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => true);
    expect(active).toEqual(new Set(["omp-grok-build:grok@example.com"]));
  });

  it("ignores keys that do not match session:sticky:*", () => {
    const stickyRows = [
      {
        key: "other:sticky:google-antigravity:session-1",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:other:google-antigravity:session-2",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:sticky",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:sticky:",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:sticky:google-antigravity:valid-session",
        value: JSON.stringify({ credentialId: 2, lastUsedAtMs: 1000 }),
      },
    ];
    const credentialRows = [
      {
        id: 1,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "invalid@example.com" }),
      },
      {
        id: 2,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "valid@example.com" }),
      },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => true);
    expect(active).toEqual(new Set(["omp-antigravity:valid@example.com"]));
  });

  it("skips a provider whose credential has neither email nor accountId", () => {
    const stickyRows = [
      {
        key: "session:sticky:google-antigravity:session-1",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
      {
        key: "session:sticky:cursor:session-2",
        value: JSON.stringify({ credentialId: 2, lastUsedAtMs: 3000 }),
      },
    ];
    const credentialRows = [
      { id: 1, provider: "google-antigravity", data: JSON.stringify({ projectId: "proj-only" }) },
      { id: 2, provider: "cursor", data: JSON.stringify({ accountId: "acc-123" }) },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => true);
    expect(active).toEqual(new Set(["omp-cursor:acc-123"]));
  });

  it("generates base card ID when provider is not multi-account", () => {
    const stickyRows = [
      {
        key: "session:sticky:google-antigravity:session-1",
        value: JSON.stringify({ credentialId: 1, lastUsedAtMs: 5000 }),
      },
    ];
    const credentialRows = [
      {
        id: 1,
        provider: "google-antigravity",
        data: JSON.stringify({ email: "user@example.com" }),
      },
    ];
    const active = resolveActiveOmpCardIds(stickyRows, credentialRows, () => false);
    expect(active).toEqual(new Set(["omp-antigravity"]));
  });

  it("maps google-antigravity reports with raw summary into the clean 4-window layout", async () => {
    const provider = new OmpQuotaProvider({
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
      logger: createTestLogger(),
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        reports: [
          {
            provider: "google-antigravity",
            fetchedAt: Date.now(),
            metadata: { email: "test@example.com" },
            raw: {
              groups: [
                {
                  displayName: "Gemini Models",
                  buckets: [
                    {
                      bucketId: "gw",
                      displayName: "Weekly Limit Remaining",
                      remainingFraction: 0.6,
                    },
                    {
                      bucketId: "g5",
                      displayName: "Five Hour Limit Remaining",
                      remainingFraction: 1,
                    },
                  ],
                },
                {
                  displayName: "Claude and GPT models",
                  buckets: [
                    {
                      bucketId: "3pw",
                      displayName: "Weekly Limit Remaining",
                      remainingFraction: 0.9,
                    },
                    {
                      bucketId: "3p5",
                      displayName: "Five Hour Limit Remaining",
                      remainingFraction: 0.8,
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];
    const agy = cards.find((c) => c.groupId === "omp-antigravity");
    expect(agy).toBeDefined();
    expect(agy?.windows?.map((w) => w.label)).toEqual([
      "Gemini · 5 Hour",
      "Gemini · Weekly",
      "Claude/GPT · 5 Hour",
      "Claude/GPT · Weekly",
    ]);
  });

  it("deduplicates shared limits and formats labels for google-antigravity when raw is absent", async () => {
    const provider = new OmpQuotaProvider({
      agentDbPath: join(tmpdir(), "missing-omp-agent.db"),
      logger: createTestLogger(),
      usageCommandRunner: async () => ({ stdout: "", stderr: "" }),
      readReports: async () => ({
        reports: [
          {
            provider: "google-antigravity",
            fetchedAt: Date.now(),
            metadata: { email: "test@example.com" },
            limits: [
              {
                id: "google-antigravity:google:default:gemini-weekly",
                label: "Gemini",
                amount: { usedFraction: 0.4, unit: "percent" },
                window: { id: "weekly", label: "Weekly", resetsAt: Date.now() + 86_400_000 },
              },
              {
                id: "google-antigravity:google:default:gemini-5h",
                label: "Gemini",
                amount: { usedFraction: 0.1, unit: "percent" },
                window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + 18_000_000 },
              },
              {
                id: "google-antigravity:anthropic:default:3p-5h",
                label: "Claude & GPT (shared)",
                scope: { windowId: "5h", shared: true, sharedGroup: "3p-5h:5h" },
                amount: { usedFraction: 0.2, unit: "percent" },
                window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + 18_000_000 },
              },
              {
                id: "google-antigravity:openai:default:3p-5h",
                label: "Claude & GPT (shared)",
                scope: { windowId: "5h", shared: true, sharedGroup: "3p-5h:5h" },
                amount: { usedFraction: 0.2, unit: "percent" },
                window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + 18_000_000 },
              },
              {
                id: "google-antigravity:anthropic:default:3p-weekly",
                label: "Claude & GPT (shared)",
                scope: { windowId: "weekly", shared: true, sharedGroup: "3p-weekly:weekly" },
                amount: { usedFraction: 0.05, unit: "percent" },
                window: { id: "weekly", label: "Weekly", resetsAt: Date.now() + 604_800_000 },
              },
              {
                id: "google-antigravity:openai:default:3p-weekly",
                label: "Claude & GPT (shared)",
                scope: { windowId: "weekly", shared: true, sharedGroup: "3p-weekly:weekly" },
                amount: { usedFraction: 0.05, unit: "percent" },
                window: { id: "weekly", label: "Weekly", resetsAt: Date.now() + 604_800_000 },
              },
            ],
          },
        ],
      }),
    });

    const usage = await provider.fetchUsage();
    const cards = Array.isArray(usage) ? usage : [usage];
    const agy = cards.find((c) => c.groupId === "omp-antigravity");
    expect(agy).toBeDefined();
    expect(agy?.windows).toHaveLength(4);
    expect(agy?.windows?.map((w) => w.label)).toEqual([
      "Gemini · 5 Hour",
      "Gemini · Weekly",
      "Claude/GPT · 5 Hour",
      "Claude/GPT · Weekly",
    ]);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function updateOauthCredentialDb(
  dbPath: string,
  provider: string,
  data: Record<string, unknown>,
  emailSubstring?: string,
): Promise<void> {
  const sqliteSpecifier: string = "node:sqlite";
  try {
    const { DatabaseSync } = (await import(sqliteSpecifier)) as unknown as NodeSqliteModule;
    const db = new DatabaseSync(dbPath);
    if (emailSubstring === undefined) {
      db.prepare("UPDATE auth_credentials SET data = ?, updated_at = ? WHERE provider = ?;").run(
        JSON.stringify(data),
        Date.now(),
        provider,
      );
    } else {
      db.prepare(
        "UPDATE auth_credentials SET data = ?, updated_at = ? WHERE provider = ? AND data LIKE ?;",
      ).run(JSON.stringify(data), Date.now(), provider, `%${emailSubstring}%`);
    }
    db.close();
    return;
  } catch {}

  const payload = JSON.stringify(data).replaceAll("'", "''");
  const emailFilter =
    emailSubstring === undefined
      ? ""
      : ` AND data LIKE '%${emailSubstring.replaceAll("'", "''")}%'`;
  const sql = `UPDATE auth_credentials SET data = '${payload}', updated_at = ${Date.now()} WHERE provider = '${provider}'${emailFilter};`;
  await execFileAsync("sqlite3", [dbPath, sql], { timeout: 2_000 });
}

interface StatementSyncLike {
  run(...params: unknown[]): void;
}
interface DatabaseSyncLike {
  prepare(sql: string): StatementSyncLike;
  close(): void;
}
interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => DatabaseSyncLike;
}

async function canRunSqlite3(): Promise<boolean> {
  try {
    const sqliteSpecifier: string = "node:sqlite";
    await import(sqliteSpecifier);
    return true;
  } catch {}
  try {
    await execFileAsync("sqlite3", ["-version"], { timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
}

async function createOauthCredentialDb(
  dbPath: string,
  provider: string,
  data: Record<string, unknown>,
  disabledCause?: string,
  updatedAt?: number,
): Promise<void> {
  const sqliteSpecifier: string = "node:sqlite";
  try {
    const { DatabaseSync } = (await import(sqliteSpecifier)) as unknown as NodeSqliteModule;
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "CREATE TABLE IF NOT EXISTS auth_credentials (provider TEXT, data TEXT, updated_at INTEGER, identity_key TEXT, disabled_cause TEXT);",
    ).run();
    db.prepare(
      "INSERT INTO auth_credentials (provider, data, updated_at, disabled_cause) VALUES (?, ?, ?, ?);",
    ).run(provider, JSON.stringify(data), updatedAt ?? Date.now(), disabledCause ?? null);
    db.close();
    return;
  } catch {}

  const payload = JSON.stringify(data).replaceAll("'", "''");
  const cause = disabledCause === undefined ? "NULL" : `'${disabledCause.replaceAll("'", "''")}'`;
  const sql = [
    "CREATE TABLE IF NOT EXISTS auth_credentials (provider TEXT, data TEXT, updated_at INTEGER, identity_key TEXT, disabled_cause TEXT);",
    `INSERT INTO auth_credentials (provider, data, updated_at, disabled_cause) VALUES ('${provider}', '${payload}', ${updatedAt ?? Date.now()}, ${cause});`,
  ].join("");
  await execFileAsync("sqlite3", [dbPath, sql], { timeout: 2_000 });
}

async function createEmptyAuthDb(dbPath: string): Promise<void> {
  const sqliteSpecifier: string = "node:sqlite";
  try {
    const { DatabaseSync } = (await import(sqliteSpecifier)) as unknown as NodeSqliteModule;
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "CREATE TABLE IF NOT EXISTS auth_credentials (provider TEXT, data TEXT, updated_at INTEGER, identity_key TEXT, disabled_cause TEXT);",
    ).run();
    db.close();
    return;
  } catch {}

  await execFileAsync(
    "sqlite3",
    [
      dbPath,
      "CREATE TABLE IF NOT EXISTS auth_credentials (provider TEXT, data TEXT, updated_at INTEGER, identity_key TEXT, disabled_cause TEXT);",
    ],
    { timeout: 2_000 },
  );
}
