import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type pino from "pino";
import type { AgentManager, AgentManagerEvent, ManagedAgent } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import { MissionControlService } from "./service.js";
import { MissionControlStore } from "./store.js";

function createMockLogger(): pino.Logger {
  const levels = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
  const logger: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const level of levels) {
    logger[level] = vi.fn();
  }
  const mock = { ...logger, child: vi.fn(() => mock) };
  return mock as unknown as pino.Logger;
}

/** Minimal running agent the service accepts from agent_state events. */
function runningAgent(agentId: string, overrides: Partial<ManagedAgent> = {}): ManagedAgent {
  return {
    id: agentId,
    provider: "omp",
    cwd: "/tmp",
    lifecycle: "running",
    labels: {},
    internal: false,
    attention: { requiresAttention: false, attentionReason: null },
    pendingPermissions: new Map(),
    session: { isRuntimeAlive: () => true },
    ...overrides,
  } as unknown as ManagedAgent;
}

describe("MissionControlService run recovery and terminal events", () => {
  let dir: string;
  let service: MissionControlService;
  let store: MissionControlStore;
  let broadcast: ReturnType<typeof vi.fn>;
  let onEvent: ((event: AgentManagerEvent) => void) | null;
  let getAgent: ReturnType<typeof vi.fn>;
  let getRecord: ReturnType<typeof vi.fn>;
  let listRecords: ReturnType<typeof vi.fn>;
  let upsertRecord: ReturnType<typeof vi.fn>;
  let deliver: ReturnType<typeof vi.fn>;
  let realDeliver: (input: {
    agentId: string;
    message: string;
    deliveryMode: "steer" | "interrupt" | "queue";
    reason: string;
  }) => Promise<void>;
  let logger: ReturnType<typeof createMockLogger>;

  async function createService(): Promise<void> {
    logger = createMockLogger();
    broadcast = vi.fn();
    getAgent = vi.fn(() => null);
    getRecord = vi.fn(async () => null);
    listRecords = vi.fn(async () => []);
    upsertRecord = vi.fn(async () => undefined);
    onEvent = null;
    service = new MissionControlService({
      paseoHome: dir,
      logger,
      agentManager: {
        getAgent,
        subscribe: vi.fn((cb: (event: AgentManagerEvent) => void) => {
          onEvent = cb;
          return () => {};
        }),
      } as unknown as AgentManager,
      agentStorage: {
        get: getRecord,
        readFleetInventory: listRecords,
        upsert: upsertRecord,
      } as unknown as AgentStorage,
      daemonConfigStore: { get: () => ({}) } as unknown as DaemonConfigStore,
      serverId: "test-server",
      hostName: "test-host",
      broadcast,
    });
    await service.start();
    // Bypass the 60s boot restart-grace so the watchdog runs immediately.
    (service as unknown as { bootedAtMs: number }).bootedAtMs = Date.now() - 120_000;
    store = (service as unknown as { store: MissionControlStore }).store;
    // Keep the REAL delivery (with its user-stop guard) for the user-stop
    // test, then swap in a stub for the recovery assertions.
    const internals = service as unknown as { deliverMachineryPrompt: typeof realDeliver };
    realDeliver = internals.deliverMachineryPrompt.bind(service);
    deliver = vi.fn(async () => undefined);
    internals.deliverMachineryPrompt = deliver;
  }

  beforeEach(async () => {
    dir = await createTempDir("mc-recovery-", { cleanup: "manual" });
    await createService();
  });

  afterEach(async () => {
    await service.stop();
    const internals = service as unknown as { store: MissionControlStore };
    const tail = internals.store as unknown as {
      appendTail: Promise<void>;
      persistTail: Promise<void>;
    };
    await Promise.all([tail.appendTail, tail.persistTail]);
    await removeTempDir(dir);
  });

  function startRunning(agentId: string, agent?: ManagedAgent): void {
    onEvent?.({ type: "agent_state", agent: agent ?? runningAgent(agentId) });
  }

  /** emitEvent broadcasts after an async store.append; flush before asserting. */
  async function flushBroadcasts(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  test("a running agent that stays silent for hours is never prompted or reported as stalled", async () => {
    await service.stop();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      await createService();
      const agent = runningAgent("agent-1");
      getAgent.mockReturnValue(agent);
      startRunning("agent-1", agent);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
      await flushBroadcasts();
      expect(deliver).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: expect.objectContaining({ kind: "stalled" }) }),
      );
      await service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test("watchdog self-heals a dead-runtime running record after 2 minutes", async () => {
    const deadAgent = runningAgent("agent-1", {
      session: { isRuntimeAlive: () => false },
    });
    getAgent.mockReturnValue(deadAgent);
    getRecord.mockResolvedValue({
      id: "agent-1",
      provider: "omp",
      cwd: "/tmp",
      createdAt: "2026-08-08T00:00:00.000Z",
      updatedAt: "2026-08-08T00:00:00.000Z",
      lastStatus: "running",
      config: {},
      persistence: null,
    });
    upsertRecord.mockImplementation(async (record: Record<string, unknown>) => {
      expect(record.lastStatus).toBe("error");
    });
    startRunning("agent-1", deadAgent);
    const tracking = (
      service as unknown as {
        runTracking: Map<string, { deadSince: number | null }>;
      }
    ).runTracking.get("agent-1")!;
    expect(tracking.deadSince).toBeNull();

    // First observation arms the watchdog; no self-heal yet.
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).not.toHaveBeenCalled();

    // Dead for >2min now.
    tracking.deadSince = Date.now() - 121_000;
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).toHaveBeenCalledTimes(1);
    expect(upsertRecord.mock.calls[0][0]).toMatchObject({ id: "agent-1", lastStatus: "error" });
    // Abrupt kill: the run is marked interrupted (origin "system"), not
    // user-stopped.
    expect(store.getStopOrigin("agent-1")).toBe("system");
    // Stalled event broadcast.
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) => (call[0] as { event?: { kind?: string } }).event?.kind === "stalled",
      ),
    ).toBe(true);
    // One prompt continues the interrupted run, once per heal.
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        deliveryMode: "interrupt",
      }),
    );
    expect(deliver.mock.calls[0][0].message).toBe(
      "Your agent process died before your last turn finished. Continue whatever you were working on from where it stopped, then post a one-line report_status.",
    );
    // Loud watchdog log.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ component: "stall", watchdogHeal: true }),
      expect.stringContaining("Watchdog"),
    );

    // Healed: subsequent sweeps do not re-heal or re-propose.
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test("watchdog skips agents whose runtime is alive", async () => {
    getAgent.mockReturnValue(runningAgent("agent-1"));
    startRunning("agent-1");
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).not.toHaveBeenCalled();
  });

  test("running-record reconciliation heals records stuck running with no live runtime", async () => {
    getRecord.mockResolvedValue({
      id: "agent-1",
      provider: "omp",
      cwd: "/tmp",
      createdAt: "2026-08-08T00:00:00.000Z",
      updatedAt: "2026-08-08T00:00:00.000Z",
      lastStatus: "running",
      config: {},
      persistence: null,
    });
    listRecords.mockResolvedValue([
      {
        id: "agent-1",
        provider: "omp",
        cwd: "/tmp",
        createdAt: "2026-08-08T00:00:00.000Z",
        updatedAt: "2026-08-08T00:00:00.000Z",
        lastStatus: "running",
        config: {},
        persistence: null,
      },
    ]);
    // No live agent at all: a killed provider left the record running with
    // nothing behind it (daemon restart or a vanished live agent).
    getAgent.mockReturnValue(null);
    upsertRecord.mockImplementation(async (record: Record<string, unknown>) => {
      expect(record.lastStatus).toBe("error");
    });
    // First observation arms the 2-min window; no self-heal yet.
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    // Dead for >2min now: heal to error, origin system, stalled + recovery.
    const recordDeadSince = (service as unknown as { recordDeadSince: Map<string, number> })
      .recordDeadSince;
    recordDeadSince.set("agent-1", Date.now() - 121_000);
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).toHaveBeenCalledTimes(1);
    expect(upsertRecord.mock.calls[0][0]).toMatchObject({ id: "agent-1", lastStatus: "error" });
    expect(store.getStopOrigin("agent-1")).toBe("system");
    // Stalled event + recovery proposal for the interrupted run.
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) => (call[0] as { event?: { kind?: string } }).event?.kind === "stalled",
      ),
    ).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        deliveryMode: "interrupt",
      }),
    );
    // Idempotent: healed records no longer match; a second pass heals nothing.
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test("watchdog heals a tracked agent whose live agent vanished (getAgent null)", async () => {
    // The manager lost the agent entirely (killed provider dropped it without
    // an agent_state transition), but runTracking still holds it.
    startRunning("agent-1");
    getAgent.mockReturnValue(null);
    getRecord.mockResolvedValue({
      id: "agent-1",
      provider: "omp",
      cwd: "/tmp",
      createdAt: "2026-08-08T00:00:00.000Z",
      updatedAt: "2026-08-08T00:00:00.000Z",
      lastStatus: "running",
      config: {},
      persistence: null,
    });
    listRecords.mockResolvedValue([]);
    const tracking = (
      service as unknown as {
        runTracking: Map<string, { deadSince: number | null }>;
      }
    ).runTracking.get("agent-1")!;
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).not.toHaveBeenCalled();
    tracking.deadSince = Date.now() - 121_000;
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).toHaveBeenCalledTimes(1);
    expect(upsertRecord.mock.calls[0][0]).toMatchObject({ id: "agent-1", lastStatus: "error" });
    expect(store.getStopOrigin("agent-1")).toBe("system");
  });

  test("reconciliation adopts live-runtime records and skips excluded records", async () => {
    const liveAgent = runningAgent("agent-1");
    getAgent.mockImplementation((agentId: string) => (agentId === "agent-1" ? liveAgent : null));
    listRecords.mockResolvedValue([
      {
        id: "agent-1",
        provider: "omp",
        cwd: "/tmp",
        createdAt: "2026-08-08T00:00:00.000Z",
        updatedAt: "2026-08-08T00:00:00.000Z",
        lastStatus: "running",
        config: {},
        persistence: null,
      },
      {
        id: "agent-commander",
        provider: "omp",
        cwd: "/tmp",
        createdAt: "2026-08-08T00:00:00.000Z",
        updatedAt: "2026-08-08T00:00:00.000Z",
        lastStatus: "running",
        config: {},
        persistence: null,
        labels: { "paseo.mission-control": "commander" },
      },
    ]);
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    // agent-1 has a live runtime → tracked (neither healed nor ignored).
    // agent-commander has no runtime but is excluded → skipped entirely.
    // Nothing heals, nothing is prompted.
    expect(upsertRecord).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    // Test seam: reach the private run-tracking map (unchecked by design).
    const runTracking = (service as unknown as { runTracking: Map<string, unknown> }).runTracking;
    expect(runTracking.has("agent-1")).toBe(true);
    expect(runTracking.has("agent-commander")).toBe(false);
  });

  test("boot adoption tracks a live pre-restart run from its last activity, without prompting it", async () => {
    // A run that STARTED before the daemon restart stays `running` with a
    // LIVE runtime, and this process never sees its lifecycle→running
    // transition. Boot reconciliation must track it all the same.
    const lastActivityAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    getAgent.mockReturnValue(runningAgent("agent-1"));
    listRecords.mockResolvedValue([
      {
        id: "agent-1",
        provider: "omp",
        cwd: "/tmp",
        createdAt: "2026-08-08T00:00:00.000Z",
        updatedAt: "2026-08-08T00:00:00.000Z",
        lastStatus: "running",
        lastActivityAt,
        config: {},
        persistence: null,
      },
    ]);
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();

    // Test seam: reach the private run-tracking map (unchecked by design).
    const runTracking = (
      service as unknown as { runTracking: Map<string, { runStartedAt: number }> }
    ).runTracking;
    expect(runTracking.get("agent-1")?.runStartedAt).toBe(Date.parse(lastActivityAt));
    // Adoption is NOT a heal: the record stays running, origin untouched.
    expect(upsertRecord).not.toHaveBeenCalled();
    expect(store.getStopOrigin("agent-1")).toBeNull();
    // Adoption logged under component "stall" (per-record + count).
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ component: "stall", agentId: "agent-1", lastActivityAt }),
      expect.stringContaining("adopt"),
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ component: "stall", count: 1 }),
      expect.stringContaining("adopt"),
    );

    expect(deliver).not.toHaveBeenCalled();
  });

  test("boot heal of a dead pre-restart run is unchanged (dead runs heal, never adopt)", async () => {
    // A pre-restart run whose runtime DIED must keep the existing heal path:
    // record -> error, origin system, stalled + recovery. Adoption is only
    // for ALIVE runtimes.
    getAgent.mockReturnValue(null);
    getRecord.mockResolvedValue({
      id: "agent-1",
      provider: "omp",
      cwd: "/tmp",
      createdAt: "2026-08-08T00:00:00.000Z",
      updatedAt: "2026-08-08T00:00:00.000Z",
      lastStatus: "running",
      lastActivityAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      config: {},
      persistence: null,
    });
    listRecords.mockResolvedValue([
      {
        id: "agent-1",
        provider: "omp",
        cwd: "/tmp",
        createdAt: "2026-08-08T00:00:00.000Z",
        updatedAt: "2026-08-08T00:00:00.000Z",
        lastStatus: "running",
        lastActivityAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
        config: {},
        persistence: null,
      },
    ]);
    upsertRecord.mockImplementation(async (record: Record<string, unknown>) => {
      expect(record.lastStatus).toBe("error");
    });
    // First observation arms the 2-min heal window; the dead run is never
    // adopted.
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).not.toHaveBeenCalled();
    // Test seam: reach the private run-tracking map (unchecked by design).
    const runTracking = (service as unknown as { runTracking: Map<string, unknown> }).runTracking;
    expect(runTracking.has("agent-1")).toBe(false);

    // Dead for >2min now: heal exactly as before boot adoption.
    const recordDeadSince = (service as unknown as { recordDeadSince: Map<string, number> })
      .recordDeadSince;
    recordDeadSince.set("agent-1", Date.now() - 121_000);
    await (service as unknown as { runWatchdog(): Promise<void> }).runWatchdog();
    expect(upsertRecord).toHaveBeenCalledTimes(1);
    expect(upsertRecord.mock.calls[0][0]).toMatchObject({ id: "agent-1", lastStatus: "error" });
    expect(store.getStopOrigin("agent-1")).toBe("system");
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) => (call[0] as { event?: { kind?: string } }).event?.kind === "stalled",
      ),
    ).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        deliveryMode: "interrupt",
      }),
    );
    // Still never adopted, even after healing.
    expect(runTracking.has("agent-1")).toBe(false);
  });

  test("machinery prompts are never delivered to a user-stopped agent", async () => {
    startRunning("agent-1");
    store.recordStopOrigin("agent-1", "user");
    // The mock manager cannot run a prompt: delivery resolving proves it was skipped.
    await expect(
      realDeliver({
        agentId: "agent-1",
        message: "Continue from where your last turn stopped.",
        deliveryMode: "interrupt",
        reason: "recovery",
      }),
    ).resolves.toBeUndefined();
  });

  test("a new run clears the previous run's stop origin", () => {
    // The origin describes who stopped the agent's LAST run: a user cancel
    // records "user", but once a new run starts the stale origin must not
    // keep marking the agent as user-stopped on the board.
    store.recordStopOrigin("agent-1", "user");
    expect(store.getStopOrigin("agent-1")).toBe("user");
    startRunning("agent-1");
    expect(store.getStopOrigin("agent-1")).toBeNull();
  });

  test("a user prompt supersede does not record a user stop origin", () => {
    // A user prompt superseding an in-flight run is NOT a user hard-stop:
    // pendingReplacementOrigin "user" does NOT set the stop origin (which stays
    // null), so the board never shows "Stopped by you".
    startRunning(
      "agent-1",
      runningAgent("agent-1", { pendingReplacement: true, pendingReplacementOrigin: "user" }),
    );
    expect(store.getStopOrigin("agent-1")).toBeNull();
    // A machinery supersede records "machinery".
    startRunning("agent-1");
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        pendingReplacement: true,
        pendingReplacementOrigin: "machinery",
      }),
    );
    expect(store.getStopOrigin("agent-1")).toBe("machinery");
  });

  test("a user-superseded run's terminal failure is silent (no card emitted)", async () => {
    startRunning("agent-1");
    startRunning(
      "agent-1",
      runningAgent("agent-1", { pendingReplacement: true, pendingReplacementOrigin: "user" }),
    );
    // The superseded run's terminal error state: silent (no card emitted),
    // since the new run's own started card tells the story.
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError: "Interrupted by user (stopReason=aborted, model=anthropic/claude-opus-5)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: true,
        pendingReplacementOrigin: "user",
      }),
    );
    await flushBroadcasts();
    const terminalCards = broadcast.mock.calls
      .map((call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event)
      .filter((event) => event?.kind === "failed" || event?.kind === "interrupted");
    expect(terminalCards).toHaveLength(0);
    expect(store.getStopOrigin("agent-1")).toBeNull();
  });

  test("a machinery supersede and a genuine failure keep the failure card", async () => {
    // Machinery-originated interrupt (escalation/recovery): origin is
    // "machinery", the superseded run still renders as a failure.
    startRunning("agent-1");
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        pendingReplacement: true,
        pendingReplacementOrigin: "machinery",
      }),
    );
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError: "Interrupted by user (stopReason=aborted, model=anthropic/claude-opus-5)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: true,
        pendingReplacementOrigin: "machinery",
      }),
    );
    await flushBroadcasts();
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event?.kind === "failed",
      ),
    ).toBe(true);
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) =>
          (call[0] as { event?: { kind?: string } })?.event?.kind === "interrupted",
      ),
    ).toBe(false);

    // A genuine failure after a user stop (no supersede in progress) is NOT
    // an interruption: pendingReplacement is false, so the failure card stays.
    broadcast.mockClear();
    startRunning("agent-1");
    store.recordStopOrigin("agent-1", "user");
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError: "provider process crashed",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: false,
      }),
    );
    await flushBroadcasts();
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event?.kind === "failed",
      ),
    ).toBe(true);
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) =>
          (call[0] as { event?: { kind?: string } })?.event?.kind === "interrupted",
      ),
    ).toBe(false);
  });

  test("a turn_failed stream event on a user supersede emits no card", async () => {
    startRunning("agent-1");
    startRunning(
      "agent-1",
      runningAgent("agent-1", { pendingReplacement: true, pendingReplacementOrigin: "user" }),
    );
    getAgent.mockReturnValue(
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError: "Interrupted by user (stopReason=aborted, model=anthropic/claude-opus-5)",
        pendingReplacement: true,
        pendingReplacementOrigin: "user",
      }),
    );
    onEvent?.({
      type: "agent_stream",
      agentId: "agent-1",
      event: {
        type: "turn_failed",
        provider: "omp",
        turnId: "turn-1",
        error: "Interrupted by user (stopReason=aborted, model=anthropic/claude-opus-5)",
      },
    });
    await flushBroadcasts();
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) =>
          (call[0] as { event?: { kind?: string } })?.event?.kind === "interrupted" ||
          (call[0] as { event?: { kind?: string } })?.event?.kind === "failed",
      ),
    ).toBe(false);
  });

  test("the runtime's abort of the freshly-replaced turn is silent", async () => {
    startRunning("agent-1");
    startRunning(
      "agent-1",
      runningAgent("agent-1", { pendingReplacement: true, pendingReplacementOrigin: "user" }),
    );
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError:
          "Interrupted by user (stopReason=aborted, model=google-antigravity/gemini-3.6-flash)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: false,
        pendingReplacementOrigin: "user",
      }),
    );
    await flushBroadcasts();
    const terminalCards = broadcast.mock.calls
      .map((call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event)
      .filter((event) => event?.kind === "failed" || event?.kind === "interrupted");
    expect(terminalCards).toHaveLength(0);
  });

  test("user message to busy agent produces NO interrupted event and NO stopped chip, while hard stop does", async () => {
    startRunning("agent-1");
    // User replaces in-flight run with new prompt:
    startRunning(
      "agent-1",
      runningAgent("agent-1", { pendingReplacement: true, pendingReplacementOrigin: "user" }),
    );
    // Superseded turn fails with abort signature:
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError: "Interrupted by user (stopReason=aborted)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: true,
        pendingReplacementOrigin: "user",
      }),
    );
    await flushBroadcasts();
    // NO interrupted event emitted:
    const interruptedEvents = broadcast.mock.calls
      .map((call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event)
      .filter((e) => e?.kind === "interrupted");
    expect(interruptedEvents).toHaveLength(0);
    // NO stopped chip recorded:
    expect(store.getStopOrigin("agent-1")).toBeNull();

    // Genuine hard stop:
    broadcast.mockClear();
    startRunning("agent-1");
    store.recordStopOrigin("agent-1", "user");
    expect(store.getStopOrigin("agent-1")).toBe("user");
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError: "Interrupted by user (stopReason=aborted)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: false,
        pendingReplacementOrigin: null,
      }),
    );
    await flushBroadcasts();
    const hardStopEvents = broadcast.mock.calls
      .map((call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event)
      .filter((e) => e?.kind === "interrupted");
    expect(hardStopEvents.length).toBeGreaterThan(0);
  });

  test("replace -> new run -> finish leaves no stopped chip", async () => {
    startRunning("agent-1");
    // Replace in progress:
    startRunning(
      "agent-1",
      runningAgent("agent-1", { pendingReplacement: true, pendingReplacementOrigin: "user" }),
    );
    // New run starts:
    startRunning("agent-1", runningAgent("agent-1", { lifecycle: "running" }));
    expect(store.getStopOrigin("agent-1")).toBeNull();

    // New run finishes:
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "idle",
        attention: { requiresAttention: true, attentionReason: "finished" },
      }),
    );
    await flushBroadcasts();
    expect(store.getStopOrigin("agent-1")).toBeNull();
  });

  test("agent with running subagent is not marked finished/ready-for-review until subagents terminalize", async () => {
    getAgent.mockImplementation((agentId: string) => {
      return runningAgent(agentId, {
        lifecycle: "idle",
        attention: {
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: new Date(),
        },
      });
    });

    startRunning("agent-1");

    // Parent spawns a subagent (provider_subagent event upsert status: running):
    onEvent?.({
      type: "provider_subagent",
      event: {
        type: "upsert",
        subagent: {
          id: "sub-1",
          parentAgentId: "agent-1",
          provider: "omp",
          title: "Subagent 1",
          description: null,
          status: "running",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          toolCallId: null,
          cwd: null,
          subtitle: null,
        },
      },
    });

    // Parent turn completes (attention: finished):
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "idle",
        attention: { requiresAttention: true, attentionReason: "finished" },
      }),
    );
    await flushBroadcasts();

    // Finished event GATED (not emitted yet because subagent is running):
    const finishedEvents = broadcast.mock.calls
      .map((call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event)
      .filter((e) => e?.kind === "finished");
    expect(finishedEvents).toHaveLength(0);
    expect(store.getReviewState("agent-1").reviewState).toBe("none");

    // Subagent terminalizes (status: completed):
    onEvent?.({
      type: "provider_subagent",
      event: {
        type: "upsert",
        subagent: {
          id: "sub-1",
          parentAgentId: "agent-1",
          provider: "omp",
          title: "Subagent 1",
          description: null,
          status: "completed",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          toolCallId: null,
          cwd: null,
          subtitle: null,
        },
      },
    });
    await flushBroadcasts();

    // NOW finished event emits and agent is marked ready for review:
    const deferredFinishedEvents = broadcast.mock.calls
      .map((call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event)
      .filter((e) => e?.kind === "finished");
    expect(deferredFinishedEvents).toHaveLength(1);
  });

  test("interrupted parent with cancelled subagents is not stuck", async () => {
    getAgent.mockImplementation((agentId: string) => {
      return runningAgent(agentId, {
        lifecycle: "idle",
        attention: { requiresAttention: false },
      });
    });

    startRunning("agent-1");

    // Parent spawns a subagent:
    onEvent?.({
      type: "provider_subagent",
      event: {
        type: "upsert",
        subagent: {
          id: "sub-2",
          parentAgentId: "agent-1",
          provider: "omp",
          title: "Subagent 2",
          description: null,
          status: "running",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          toolCallId: null,
          cwd: null,
          subtitle: null,
        },
      },
    });

    // Interrupt cancels subagents (status: canceled):
    onEvent?.({
      type: "provider_subagent",
      event: {
        type: "upsert",
        subagent: {
          id: "sub-2",
          parentAgentId: "agent-1",
          provider: "omp",
          title: "Subagent 2",
          description: null,
          status: "canceled",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          toolCallId: null,
          cwd: null,
          subtitle: null,
        },
      },
    });
    await flushBroadcasts();

    // Parent is not stuck in deferred finish (running subagents set is empty):
    const internals = service as unknown as { runningSubagentsByAgent: Map<string, Set<string>> };
    expect(internals.runningSubagentsByAgent.get("agent-1")?.size ?? 0).toBe(0);
  });
  // ==========================================================================
  // System-abort resume (provider-killed turn proposes exactly one resume)
  // ==========================================================================

  function failedRun(agentId: string, error: string): void {
    startRunning(agentId);
    startRunning(
      agentId,
      runningAgent(agentId, {
        lifecycle: "error",
        lastError: error,
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: false,
        pendingReplacementOrigin: null,
      }),
    );
  }

  test("provider-killed abort proposes one resume, keeps the failed card", async () => {
    failedRun(
      "agent-1",
      "Request was aborted (stopReason=aborted, model=opencode-go/muse-spark-1.3-contributor)",
    );
    await flushBroadcasts();
    expect(
      broadcast.mock.calls.some(
        (call: unknown[]) => (call[0] as { event?: { kind?: string } })?.event?.kind === "failed",
      ),
    ).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        deliveryMode: "steer",
      }),
    );
  });

  test("same abort erroring twice proposes once; a fresh run re-arms", async () => {
    failedRun(
      "agent-1",
      "Request was aborted (stopReason=aborted, model=opencode-go/muse-spark-1.3-contributor)",
    );
    await flushBroadcasts();
    expect(deliver).toHaveBeenCalledTimes(1);
    // Same run epoch erroring again (both stream + state paths funnel here):
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError:
          "Request was aborted (stopReason=aborted, model=opencode-go/muse-spark-1.3-contributor)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: false,
        pendingReplacementOrigin: null,
      }),
    );
    await flushBroadcasts();
    expect(deliver).toHaveBeenCalledTimes(1);
    // Fresh run aborts again: new epoch, new proposal.
    startRunning("agent-1");
    failedRun(
      "agent-1",
      "Request was aborted (stopReason=aborted, model=opencode-go/muse-spark-1.3-contributor)",
    );
    await flushBroadcasts();
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  test("user interrupt noise never proposes a resume", async () => {
    failedRun("agent-1", "Interrupted by user (stopReason=aborted, model=anthropic/claude-opus-5)");
    await flushBroadcasts();
    expect(deliver).not.toHaveBeenCalled();
  });

  test("user stop origin and superseded runs never propose a resume", async () => {
    startRunning("agent-1");
    store.recordStopOrigin("agent-1", "user");
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError:
          "Request was aborted (stopReason=aborted, model=opencode-go/muse-spark-1.3-contributor)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: false,
        pendingReplacementOrigin: null,
      }),
    );
    await flushBroadcasts();
    expect(deliver).not.toHaveBeenCalled();
    startRunning("agent-1");
    startRunning(
      "agent-1",
      runningAgent("agent-1", {
        lifecycle: "error",
        lastError:
          "Request was aborted (stopReason=aborted, model=opencode-go/muse-spark-1.3-contributor)",
        attention: { requiresAttention: true, attentionReason: "error" },
        pendingReplacement: true,
        pendingReplacementOrigin: "machinery",
      }),
    );
    await flushBroadcasts();
    expect(deliver).not.toHaveBeenCalled();
  });

  test("plain provider errors never propose a resume", async () => {
    failedRun("agent-1", "provider process crashed");
    await flushBroadcasts();
    expect(deliver).not.toHaveBeenCalled();
  });
});
