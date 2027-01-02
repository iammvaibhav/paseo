import { describe, expect, it } from "vitest";
import {
  MAX_STORED_TURN_METRICS,
  recordTurnMetrics,
  stampTurnCompletionUsage,
} from "./agent-manager.js";
import { toStoredAgentRecord, type ManagedAgent } from "./agent-projections.js";
import { parseStoredAgentRecord } from "./agent-storage.js";
import { readAllTimelineRows } from "./timeline/testing.js";
import { AgentTimeline } from "./timeline/index.js";
import { projectTimelineRows } from "./timeline-projection.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import type { AgentUsage } from "./agent-sdk-types.js";

const METRICS: AgentUsage = {
  inputTokens: 10,
  outputTokens: 5,
  durationMs: 1200,
  model: "test-model",
};

async function seedTurn(timeline: AgentTimeline, agentId: string, turnId: string): Promise<void> {
  await timeline.create({ agentId });
  await timeline.append({ agentId }, [
    { item: { type: "user_message", text: "hi", clientMessageId: "c1" }, turnId },
    { item: { type: "assistant_message", text: "hello" }, turnId },
  ]);
}

describe("stampTurnCompletionUsage", () => {
  it("returns undefined when nothing is known", () => {
    expect(
      stampTurnCompletionUsage({ usage: undefined, startedAt: null, model: null }),
    ).toBeUndefined();
  });

  it("creates a usage object when the provider reported none", () => {
    const stamped = stampTurnCompletionUsage({
      usage: undefined,
      startedAt: new Date(),
      model: "m",
    });
    expect(stamped?.model).toBe("m");
    expect(typeof stamped?.durationMs).toBe("number");
  });

  it("stamps duration and model while keeping provider fields", () => {
    const stamped = stampTurnCompletionUsage({
      usage: { inputTokens: 3 },
      startedAt: new Date(Date.now() - 2000),
      model: "mgr-model",
    });
    expect(stamped?.inputTokens).toBe(3);
    expect(stamped?.model).toBe("mgr-model");
    expect(typeof stamped?.durationMs).toBe("number");
    expect(stamped?.durationMs ?? 0).toBeGreaterThanOrEqual(0);
  });

  it("keeps the provider-reported model over the manager model", () => {
    const stamped = stampTurnCompletionUsage({
      usage: { model: "provider-model" },
      startedAt: null,
      model: "manager-model",
    });
    expect(stamped?.model).toBe("provider-model");
  });
});

describe("stampRowMetrics", () => {
  it("stamps the assistant row of the turn", async () => {
    const timeline = new AgentTimeline();
    await seedTurn(timeline, "agent-1", "turn-1");
    const updated = await timeline.stampRowMetrics({ agentId: "agent-1" }, "turn-1", METRICS);
    expect(updated).toMatchObject({ turnId: "turn-1", metrics: METRICS });
    const rows = await readAllTimelineRows(timeline, { agentId: "agent-1" });
    expect(rows.find((row) => row.item.type === "assistant_message")).toMatchObject({
      metrics: METRICS,
    });
    expect(rows.find((row) => row.item.type === "user_message")?.metrics).toBeUndefined();
  });

  it("returns null when the turn has no assistant row", async () => {
    const timeline = new AgentTimeline();
    await timeline.create({ agentId: "agent-2" });
    expect(await timeline.stampRowMetrics({ agentId: "agent-2" }, "missing", METRICS)).toBeNull();
  });

  it("keeps the stamp when a later chunk of the same message streams in", async () => {
    const timeline = new AgentTimeline();
    await seedTurn(timeline, "agent-3", "turn-1");
    await timeline.stampRowMetrics({ agentId: "agent-3" }, "turn-1", METRICS);
    await timeline.append({ agentId: "agent-3" }, [
      { item: { type: "assistant_message", text: " more" }, turnId: "turn-1" },
    ]);
    const rows = await readAllTimelineRows(timeline, { agentId: "agent-3" });
    expect(rows.find((row) => row.item.type === "assistant_message")).toMatchObject({
      metrics: METRICS,
    });
  });
});

describe("findOldestUnenrichedPromptByText", () => {
  it("returns submitted prompts of the same text oldest first until one is acknowledged", async () => {
    const timeline = new AgentTimeline();
    const scope = { agentId: "agent-fifo" };
    await timeline.create(scope);
    await timeline.ingest(scope, {
      item: { type: "user_message", text: "same", clientMessageId: "a" },
    });
    await timeline.ingest(scope, {
      item: { type: "user_message", text: "same", clientMessageId: "b" },
    });
    expect((await timeline.findOldestUnenrichedPromptByText(scope, "same"))?.item).toMatchObject({
      clientMessageId: "a",
    });
    await timeline.attachProviderMessageId(scope, "a", "provider-a");
    expect((await timeline.findOldestUnenrichedPromptByText(scope, "same"))?.item).toMatchObject({
      clientMessageId: "b",
    });
    expect(await timeline.findOldestUnenrichedPromptByText(scope, "other")).toBeNull();
  });
});

describe("turn-metrics projection carry", () => {
  it("carries row metrics onto projected entries across assistant merges", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        item: { type: "assistant_message", text: "a" },
        turnId: "turn-1",
        metrics: METRICS,
      },
      {
        seq: 2,
        timestamp: "2026-01-01T00:00:01.000Z",
        item: { type: "assistant_message", text: "b" },
        turnId: "turn-1",
        metrics: METRICS,
      },
    ];
    const entries = projectTimelineRows({ rows, mode: "projected" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ metrics: METRICS });
  });
});

describe("recordTurnMetrics size bound", () => {
  it("enforces the bounded size and evicts oldest entries in FIFO order", () => {
    const map = new Map<string, AgentUsage>();
    for (let i = 1; i <= 5; i++) {
      recordTurnMetrics(map, `turn-${i}`, { ...METRICS, inputTokens: i }, 3);
    }
    expect(map.size).toBe(3);
    expect(map.has("turn-1")).toBe(false);
    expect(map.has("turn-2")).toBe(false);
    expect(map.has("turn-3")).toBe(true);
    expect(map.has("turn-4")).toBe(true);
    expect(map.has("turn-5")).toBe(true);
    expect(map.get("turn-5")?.inputTokens).toBe(5);
  });

  it("defaults to MAX_STORED_TURN_METRICS (500)", () => {
    const map = new Map<string, AgentUsage>();
    for (let i = 1; i <= 505; i++) {
      recordTurnMetrics(map, `turn-${i}`, { ...METRICS, inputTokens: i });
    }
    expect(map.size).toBe(MAX_STORED_TURN_METRICS);
    expect(map.has("turn-1")).toBe(false);
    expect(map.has("turn-5")).toBe(false);
    expect(map.has("turn-6")).toBe(true);
    expect(map.has("turn-505")).toBe(true);
  });
});

describe("reAttachRowMetrics after a rebuild", () => {
  it("re-attaches metrics to assistant rows by matchKey (messageId)", async () => {
    const timeline = new AgentTimeline();
    const scope = { agentId: "agent-rebuild" };
    // Simulate a timeline rebuilt from provider history (no turnId, but assistant has messageId)
    await timeline.create(scope);
    await timeline.append(scope, [
      { item: { type: "user_message", text: "what is 2+2?" } },
      { item: { type: "assistant_message", text: "4", messageId: "msg-assistant-1" } },
    ]);
    const usage = { inputTokens: 42, outputTokens: 1, durationMs: 500, model: "e2e-fast" };

    const result = await timeline.reAttachRowMetrics(scope, new Map([["msg-assistant-1", usage]]));
    expect(result.attachedCount).toBe(1);
    expect(result.droppedKeys).toEqual([]);

    const page = await timeline.fetch(scope);
    expect(page.rows.find((r) => r.item.type === "assistant_message")?.metrics).toEqual(usage);
  });

  it("drops metrics when no assistant row matches the matchKey", async () => {
    const timeline = new AgentTimeline();
    const scope = { agentId: "agent-orphan" };
    await timeline.create(scope);
    await timeline.append(scope, [
      { item: { type: "user_message", text: "hello" } },
      { item: { type: "assistant_message", text: "hi", messageId: "msg-real" } },
    ]);
    const result = await timeline.reAttachRowMetrics(
      scope,
      new Map([
        ["msg-real", { inputTokens: 10, outputTokens: 2 }],
        ["msg-orphaned-turn", { inputTokens: 99, outputTokens: 99 }],
      ]),
    );
    expect(result.attachedCount).toBe(1);
    expect(result.droppedKeys).toEqual(["msg-orphaned-turn"]);
    const rows = await readAllTimelineRows(timeline, scope);
    expect(rows.find((r) => r.item.type === "assistant_message")?.metrics).toEqual({
      inputTokens: 10,
      outputTokens: 2,
    });
    expect(rows.some((r) => r.metrics?.inputTokens === 99)).toBe(false);
  });
});

describe("persist and reload turn metrics", () => {
  it("persists turnMetrics map with stored agent record and reloads it", () => {
    const turnMetricsMap = new Map<string, AgentUsage>([
      ["turn-1-msg", { inputTokens: 10, outputTokens: 5, durationMs: 100, model: "m1" }],
      ["turn-2-msg", { inputTokens: 20, outputTokens: 10, durationMs: 200, model: "m2" }],
    ]);

    const mockAgent: ManagedAgent = {
      id: "agent-persist-test",
      provider: "mock",
      cwd: "/tmp",
      session: null,
      lifecycle: "closed",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      pendingReplacement: false,
      pendingReplacementOrigin: null,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      foregroundTurnWaiters: new Set(),
      finalizedForegroundTurnIds: new Map(),
      unsubscribeSession: null,
      persistence: null,
      lastUserMessageAt: null,
      attention: { requiresAttention: false },
      labels: {},
      turnMetrics: turnMetricsMap,
      config: { provider: "mock", cwd: "/tmp" },
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsSessionListing: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
    };

    const stored = toStoredAgentRecord(mockAgent);
    expect(stored.turnMetrics).toBeDefined();
    expect(stored.turnMetrics?.["turn-1-msg"]).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 100,
      model: "m1",
    });
    expect(stored.turnMetrics?.["turn-2-msg"]).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      durationMs: 200,
      model: "m2",
    });

    const reloaded = parseStoredAgentRecord(JSON.parse(JSON.stringify(stored)));
    expect(reloaded.turnMetrics).toEqual({
      "turn-1-msg": { inputTokens: 10, outputTokens: 5, durationMs: 100, model: "m1" },
      "turn-2-msg": { inputTokens: 20, outputTokens: 10, durationMs: 200, model: "m2" },
    });
  });
});
