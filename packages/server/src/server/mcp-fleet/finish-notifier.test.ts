import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentManager, AgentManagerEvent } from "../agent/agent-manager.js";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";
import type { FleetAgentWaitResult } from "../agent/tools/fleet-wait.js";
import {
  createMcpFinishLocalAgents,
  createMcpFinishNotifier,
  type McpAgentDelivery,
  type McpAssistantMessage,
  type McpClientBinding,
  type McpFinishLocalAgents,
  type McpFinishNotifier,
  type McpFinishRunStart as RunStart,
} from "./finish-notifier.js";

interface Received {
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const result = (fields: Partial<FleetAgentWaitResult>): FleetAgentWaitResult => ({
  ok: true,
  host: "blrofc3",
  agentId: "agent-1",
  status: "idle",
  finished: true,
  needsPermission: false,
  timedOut: false,
  turnId: null,
  title: "Essay writer",
  bucket: "ready",
  lastMessage: "Done.",
  error: null,
  ...fields,
});

// The agent's run never resumes; the watch is only ever suspended.
const neverStarts = () => Promise.withResolvers<RunStart>().promise;

// The agent's run never resumes; the wait ends when the notifier gives up on it.
function rejectsOnAbort(_agentId: string, signal: AbortSignal): Promise<RunStart> {
  const never = Promise.withResolvers<RunStart>();
  signal.addEventListener("abort", () => never.reject(signal.reason), { once: true });
  return never.promise;
}

describe("createMcpFinishNotifier", () => {
  let server: Server;
  let url: string;
  let received: Received[];
  let statuses: number[];
  /** Response bodies, in order; "{}" once empty. */
  let replies: string[];
  let firstRequest: PromiseWithResolvers<void>;
  // Resolves once this many webhook requests have arrived.
  let awaitedCount = Number.POSITIVE_INFINITY;
  let countReached: PromiseWithResolvers<void>;
  let dir: string;
  let journalPath: string;

  beforeEach(async () => {
    received = [];
    statuses = [];
    replies = [];
    firstRequest = Promise.withResolvers<void>();
    countReached = Promise.withResolvers<void>();
    awaitedCount = Number.POSITIVE_INFINITY;
    dir = await mkdtemp(path.join(tmpdir(), "finish-notifier-"));
    journalPath = path.join(dir, "mcp-fleet", "finish-watches.jsonl");
    server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      received.push({ headers: req.headers, body: JSON.parse(raw) });
      firstRequest.resolve();
      if (received.length >= awaitedCount) countReached.resolve();
      res.statusCode = statuses.shift() ?? 200;
      res.end(replies.shift() ?? "{}");
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", () => resolve());
    await promise;
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  });

  afterEach(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Zero delays: arm() resolves once delivery is done, so tests await it.
  const notifier = () =>
    createMcpFinishNotifier({
      // The ref resolves to the raw key; the "Bearer " prefix stays from the config value.
      resolveSecret: async (value) => (value === "aside://me@x/item1" ? "crsr_secret" : value),
      logger: pino({ level: "silent" }),
      pollMs: 0,
      retryDelaysMs: [0, 0],
    });

  it("posts the finished event with context and a vault-resolved Authorization header", async () => {
    const waits: Array<{ agentId: string; host?: string }> = [];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url, headers: { Authorization: "Bearer aside://me@x/item1" } },
      agentId: "agent-1",
      host: "blrofc3",
      tool: "fleet_create_agent",
      context: "essay-42",
      waitForAgent: async (input) => {
        waits.push(input);
        // First chunk times out while the agent still runs; the second sees it finish.
        return waits.length === 1
          ? result({ status: "running", finished: false, timedOut: true, lastMessage: null })
          : result({});
      },
    });
    expect(waits).toHaveLength(2);
    expect(waits.every((w) => w.agentId === "agent-1" && w.host === "blrofc3")).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe("Bearer crsr_secret");
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agent.finished",
      reason: "finished",
      final: true,
      client: "grok-bot",
      context: "essay-42",
      agent: {
        id: "agent-1",
        host: "blrofc3",
        title: "Essay writer",
        status: "idle",
        bucket: "ready",
        lastMessage: "Done.",
        error: null,
      },
      trigger: { tool: "fleet_create_agent" },
    });
  });

  it("sends needs_permission once while blocked, then the final event", async () => {
    let calls = 0;
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_send_prompt",
      context: null,
      waitForAgent: async () => {
        calls += 1;
        if (calls <= 3)
          return result({ status: "permission", finished: false, needsPermission: true });
        return result({ status: "error", error: "boom" });
      },
    });
    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.needs_permission",
      "paseo.agent.finished",
    ]);
    expect(received[1]!.body).toMatchObject({
      reason: "errored",
      context: null,
      agent: { error: "boom" },
    });
  });

  it("keeps waiting through a failed or unreachable wait", async () => {
    let calls = 0;
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => {
        calls += 1;
        if (calls === 1) throw new Error("peer offline");
        if (calls === 2) return result({ ok: false, error: "unreachable" });
        return result({});
      },
    });
    expect(calls).toBe(3);
    expect(received).toHaveLength(1);
  });

  it("retries a 5xx, and never retries a 4xx that is not rate limiting", async () => {
    statuses = [503];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => result({}),
    });
    expect(received).toHaveLength(2);

    received = [];
    statuses = [401];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => result({}),
    });
    expect(received).toHaveLength(1);
  });

  it("retries a rate-limited 400 under one deliveryId, and marks an event that runs out of retries", async () => {
    const deliveryLogPath = path.join(dir, "mcp-fleet", "webhook-deliveries.jsonl");
    const subject = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      retryDelaysMs: [0, 0, 0],
      deliveryLogPath,
    });
    const arm = (agentId: string) =>
      subject.arm({
        client: "grok-bot",
        targetRef: { name: "grok-bot" },
        target: { url },
        agentId,
        tool: "fleet_send_prompt",
        context: null,
        waitForAgent: async () => result({ agentId }),
      });
    // The live failure: the receiver throttles with a 400, then accepts.
    statuses = [400, 429];
    replies = ['{"error":"Automation run rate limit exceeded"}'];
    await arm("a");
    expect(received).toHaveLength(3);
    const deliveryId = received[0]!.body.deliveryId;
    expect(deliveryId).toEqual(expect.any(String));
    for (const request of received) {
      expect(request.body.deliveryId).toBe(deliveryId);
      expect(request.headers["x-paseo-delivery-id"]).toBe(deliveryId);
    }

    // 4 attempts allowed (3 delays), every one failing.
    statuses = [503, 503, 503, 503];
    await arm("b");

    const rows = await subject.listDeliveries({ client: "grok-bot", limit: 20 });
    expect(
      rows.deliveries
        .toReversed()
        .map((row) => [row.agentId, row.attempt, row.status, row.outcome, row.failure ?? null]),
    ).toEqual([
      ["a", 1, 400, "retrying", null],
      ["a", 2, 429, "retrying", null],
      ["a", 3, 200, "delivered", null],
      ["b", 1, 503, "retrying", null],
      ["b", 2, 503, "retrying", null],
      ["b", 3, 503, "retrying", null],
      ["b", 4, 503, "failed", "exhausted"],
    ]);
    expect(
      rows.deliveries
        .filter((row) => row.agentId === "a")
        .every((row) => row.deliveryId === deliveryId),
    ).toBe(true);
    expect(rows.deliveries.find((row) => row.outcome === "retrying")?.nextAttemptAt).toEqual(
      expect.any(String),
    );
    expect(rows.totals).toMatchObject({ events: 2, delivered: 1, failed: 1, attempts: 7 });
  });

  it("records every webhook attempt, retries included, and lists them per client", async () => {
    const deliveryLogPath = path.join(dir, "mcp-fleet", "webhook-deliveries.jsonl");
    const subject = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      retryDelaysMs: [0, 0],
      deliveryLogPath,
    });
    const arm = (client: string, agentId: string) =>
      subject.arm({
        client,
        targetRef: { name: client },
        target: { url },
        agentId,
        turnId: `turn-${agentId}`,
        tool: "fleet_send_prompt",
        context: `review ${agentId}`,
        waitForAgent: async () => result({ agentId, turnId: `turn-${agentId}` }),
      });
    // a: a 400 that is not rate limiting (final); b: 503 then delivered; c: another client.
    statuses = [400];
    await arm("grok-bot", "a");
    statuses = [503];
    await arm("grok-bot", "b");
    await arm("other-bot", "c");

    const all = await subject.listDeliveries({ client: "grok-bot", limit: 10 });
    expect(all.totals).toEqual({
      events: 2,
      delivered: 1,
      failed: 1,
      suppressed: 0,
      attempts: 3,
      byStatus: { "200": 1, "400": 1, "503": 1 },
    });
    // Newest first.
    expect(
      all.deliveries.map((row) => [row.agentId, row.attempt, row.status, row.outcome]),
    ).toEqual([
      ["b", 2, 200, "delivered"],
      ["b", 1, 503, "retrying"],
      ["a", 1, 400, "failed"],
    ]);
    expect(all.deliveries[2]).toMatchObject({
      client: "grok-bot",
      event: "paseo.agent.finished",
      reason: "finished",
      turnId: "turn-a",
      context: "review a",
      response: "{}",
    });
    const failed = await subject.listDeliveries({
      client: "grok-bot",
      failedOnly: true,
      limit: 10,
    });
    expect(failed.deliveries.map((row) => [row.agentId, row.status])).toEqual([
      ["b", 503],
      ["a", 400],
    ]);
    // A restarted daemon reads the same history.
    const restarted = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      deliveryLogPath,
    });
    expect(
      (await restarted.listDeliveries({ client: "other-bot", limit: 10 })).totals,
    ).toMatchObject({ events: 1, delivered: 1 });
  });

  // A peer's daemon restarting (deploy, crash) closes the agent there: its
  // wait ends "closed" without the run having finished. The peer resumes the
  // agent as a new turn shortly after.
  it("a peer run closed by its host restarting: interrupted, then the resumed run's finish", async () => {
    const waits: Array<string | undefined> = [];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      host: "macbook",
      turnId: "turn-1",
      tool: "fleet_create_agent",
      context: "sleep-research",
      waitForAgent: async (input) => {
        waits.push(input.turnId);
        if (input.turnId === "turn-1") {
          return result({ status: "closed", turnId: "turn-1", lastMessage: "Half done." });
        }
        if (input.turnId === "turn-2") {
          return result({ turnId: "turn-2", lastMessage: "Full report." });
        }
        // Unbound probes: the peer is still restarting, then reports the
        // agent idle on the interrupted turn, then running the resumed turn.
        const probes = waits.filter((turnId) => turnId === undefined).length;
        if (probes === 1) return result({ ok: false, error: "peer unreachable" });
        if (probes === 2) return result({ status: "closed", turnId: "turn-1" });
        return result({ status: "running", finished: false, timedOut: true, turnId: "turn-2" });
      },
    });

    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.interrupted",
      "paseo.agent.finished",
    ]);
    expect(received[0]!.body).toMatchObject({
      reason: "interrupted",
      final: false,
      context: "sleep-research",
      agent: { turnId: "turn-1", status: "closed", lastMessage: "Half done." },
    });
    expect(received[1]!.body).toMatchObject({
      reason: "finished",
      final: true,
      context: "sleep-research",
      agent: { turnId: "turn-2", status: "idle", lastMessage: "Full report." },
    });
  });

  it("a peer that restarted before its close reached us: the lost turn is an interruption", async () => {
    const waits: Array<string | undefined> = [];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      host: "macbook",
      turnId: "turn-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async (input) => {
        waits.push(input.turnId);
        const boundWaits = waits.filter((turnId) => turnId === "turn-1").length;
        if (input.turnId === "turn-1") {
          // The connection drops mid-wait; the restarted peer no longer knows the turn.
          if (boundWaits === 1) throw new Error("Transport closed (code 1005)");
          if (boundWaits === 2) return result({ ok: false, error: "peer unreachable" });
          return result({
            status: "pending",
            finished: false,
            turnId: "turn-1",
            lastMessage: null,
          });
        }
        if (input.turnId === "turn-2") return result({ turnId: "turn-2", lastMessage: "Report." });
        return result({ status: "running", finished: false, timedOut: true, turnId: "turn-2" });
      },
    });

    expect(waits).toEqual(["turn-1", "turn-1", "turn-1", undefined, "turn-2"]);
    expect(received.map((r) => [r.body.type, r.body.final])).toEqual([
      ["paseo.agent.interrupted", false],
      ["paseo.agent.finished", true],
    ]);
    expect(received[1]!.body).toMatchObject({
      reason: "finished",
      agent: { turnId: "turn-2", lastMessage: "Report." },
    });
  });

  it("a turn that has not started yet is waited out while the host stays reachable", async () => {
    let calls = 0;
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      host: "macbook",
      turnId: "turn-1",
      tool: "fleet_send_prompt",
      context: null,
      waitForAgent: async () => {
        calls += 1;
        return calls < 3
          ? result({ status: "pending", finished: false, turnId: "turn-1", lastMessage: null })
          : result({ turnId: "turn-1" });
      },
    });
    expect(received.map((r) => [r.body.type, r.body.reason])).toEqual([
      ["paseo.agent.finished", "finished"],
    ]);
  });

  it("a peer run that never resumes after its host closed it ends with reason interrupted", async () => {
    await createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      resumeGraceMs: 20,
    }).arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      host: "macbook",
      turnId: "turn-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () =>
        result({ status: "closed", turnId: "turn-1", lastMessage: "Half." }),
    });

    expect(received.map((r) => [r.body.type, r.body.reason, r.body.final])).toEqual([
      ["paseo.agent.interrupted", "interrupted", false],
      ["paseo.agent.finished", "interrupted", true],
    ]);
    expect(received[1]!.body).toMatchObject({
      agent: { status: "closed", lastMessage: "Half." },
    });
  });

  it("an agent this daemon hosts that is closed reports closed at once", async () => {
    await createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      localAgents: {
        activeTurnId: () => "turn-1",
        waitForRunStart: neverStarts,
        hosts: async () => true,
      },
    }).arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => result({ status: "closed", turnId: "turn-1" }),
    });

    expect(received.map((r) => [r.body.type, r.body.reason, r.body.final])).toEqual([
      ["paseo.agent.finished", "closed", true],
    ]);
  });

  it("a turn the agent canceled (Stop, or a user prompt replacing it) posts reason interrupted", async () => {
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      turnId: "turn-1",
      tool: "fleet_send_prompt",
      context: null,
      waitForAgent: async () =>
        result({ status: "interrupted", turnId: "turn-1", bucket: "running" }),
    });

    expect(received.map((r) => [r.body.type, r.body.reason, r.body.final])).toEqual([
      ["paseo.agent.finished", "interrupted", true],
    ]);
    expect(received[0]!.body).toMatchObject({
      agent: { turnId: "turn-1", status: "interrupted", bucket: "running" },
    });
  });

  // A restart: the first notifier is suspended, the second restores from the same journal.
  const daemon = (options: {
    localAgents?: McpFinishLocalAgents;
    retryDelaysMs?: number[];
    resumeGraceMs?: number;
  }) =>
    createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      journalPath,
      pollMs: 0,
      retryDelaysMs: options.retryDelaysMs ?? [0, 0],
      resumeGraceMs: options.resumeGraceMs ?? 60_000,
      localAgents: options.localAgents,
    });

  const localAgents = (
    waitForRunStart: McpFinishLocalAgents["waitForRunStart"],
  ): McpFinishLocalAgents => ({
    activeTurnId: () => "turn-1",
    waitForRunStart,
    hosts: async () => true,
  });

  const journal = async () =>
    (await readFile(journalPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  // The run the client prompted is cut by the shutdown; closing the agent
  // ends the pending wait with "closed", which is not the run's end.
  async function armThenRestart() {
    const shutdownClose = Promise.withResolvers<FleetAgentWaitResult>();
    const before = daemon({ localAgents: localAgents(neverStarts) });
    const armed = before.arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_send_prompt",
      context: "theme-research",
      waitForAgent: () => shutdownClose.promise,
    });
    await before.suspend();
    shutdownClose.resolve(result({ status: "closed" }));
    await armed;
    expect(received).toHaveLength(0);
  }

  it("reports the run the restarted daemon resumes, once", async () => {
    await armThenRestart();

    const resumed = Promise.withResolvers<RunStart>();
    const waits: string[] = [];
    const binding: McpClientBinding = {
      target: { url },
      waitForAgent: async (input) => {
        waits.push(input.agentId);
        // The restored watch is rebound to the resumed run's turn.
        expect(input.turnId).toBe("turn-2");
        return result({ lastMessage: "Screenshots saved.", turnId: "turn-2" });
      },
    };
    const after = daemon({ localAgents: localAgents(() => resumed.promise) });
    const { restored, settled } = await after.restore(async (client) =>
      client === "grok-bot" ? binding : null,
    );
    expect(restored).toBe(1);
    // The watch blocks on the resume, so its closed state is not reported.
    expect(waits).toHaveLength(0);
    resumed.resolve({ local: true, turnId: "turn-2" });
    await settled;

    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agent.finished",
      reason: "finished",
      client: "grok-bot",
      context: "theme-research",
      agent: {
        id: "agent-1",
        status: "idle",
        turnId: "turn-2",
        lastMessage: "Screenshots saved.",
      },
      trigger: { tool: "fleet_send_prompt" },
    });
    const entries = await journal();
    expect(entries.map((entry) => entry.event)).toEqual([
      "armed",
      "suspended",
      "restored",
      "resumed",
      "fired",
      "delivered",
    ]);
    expect(entries[0]).toMatchObject({ agentId: "agent-1", turnId: "turn-1" });
    expect(entries[3]).toMatchObject({ turnId: "turn-2" });

    const again = await daemon({}).restore(async () => {
      throw new Error("a settled watch is never restored");
    });
    expect(again.restored).toBe(0);
  });

  it("reports interrupted when the agent's run never resumes", async () => {
    await armThenRestart();

    // The notifier's own grace deadline is what this case waits out.
    const after = daemon({ resumeGraceMs: 1, localAgents: localAgents(rejectsOnAbort) });
    const binding: McpClientBinding = {
      target: { url },
      waitForAgent: async () => result({ status: "closed" }),
    };
    const { settled } = await after.restore(async () => binding);
    await settled;

    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agent.finished",
      reason: "interrupted",
      agent: { status: "closed" },
    });
  });

  it("a restart while waiting on a peer's resume picks that wait back up, without resending", async () => {
    // Remote agent: hosted on a peer, so this daemon's localAgents does not host it.
    const remote = (waitForRunStart: McpFinishLocalAgents["waitForRunStart"]) => ({
      ...localAgents(waitForRunStart),
      hosts: async () => false,
    });
    const probing = Promise.withResolvers<void>();
    const before = daemon({ localAgents: remote(neverStarts) });
    const armed = before.arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      host: "macbook",
      turnId: "turn-1",
      tool: "fleet_create_agent",
      context: "sleep-research",
      waitForAgent: (input) => {
        if (input.turnId === "turn-1") {
          return Promise.resolve(result({ status: "closed", turnId: "turn-1" }));
        }
        // The peer is still down when this daemon shuts down.
        probing.resolve();
        return Promise.withResolvers<FleetAgentWaitResult>().promise;
      },
    });
    await probing.promise;
    await before.suspend();
    await armed;
    expect(received.map((r) => r.body.type)).toEqual(["paseo.agent.interrupted"]);

    const waits: Array<string | undefined> = [];
    const after = daemon({ localAgents: remote(rejectsOnAbort) });
    const { restored, settled } = await after.restore(async () => ({
      target: { url },
      waitForAgent: async (input) => {
        waits.push(input.turnId);
        if (input.turnId === "turn-2") return result({ turnId: "turn-2", lastMessage: "Report." });
        if (input.turnId === undefined) {
          return result({ status: "running", finished: false, timedOut: true, turnId: "turn-2" });
        }
        throw new Error(`the interrupted turn is not waited on again: ${input.turnId}`);
      },
    }));
    expect(restored).toBe(1);
    await settled;

    expect(waits).toEqual([undefined, "turn-2"]);
    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.interrupted",
      "paseo.agent.finished",
    ]);
    expect(received[1]!.body).toMatchObject({
      reason: "finished",
      final: true,
      agent: { turnId: "turn-2", lastMessage: "Report." },
    });
    expect((await journal()).map((entry) => entry.event)).toEqual([
      "armed",
      "interrupted",
      "fired",
      "delivered",
      "suspended",
      "restored",
      "resumed",
      "fired",
      "delivered",
    ]);
  });

  it("sends again an event the restart cut off mid-retry", async () => {
    statuses = [503];
    const before = daemon({ retryDelaysMs: [60_000] });
    const armed = before.arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => result({}),
    });
    await firstRequest.promise;
    await before.suspend();
    await armed;

    const binding: McpClientBinding = {
      target: { url },
      waitForAgent: async () => {
        throw new Error("a fired event is resent, not re-watched");
      },
    };
    const { settled } = await daemon({}).restore(async () => binding);
    await settled;

    expect(received).toHaveLength(2);
    // Same event, same deliveryId, so the receiver can drop the duplicate.
    expect(received[1]!.body).toEqual(received[0]!.body);
    expect(received[1]!.body.deliveryId).toEqual(expect.any(String));
    expect(received[1]!.headers["x-paseo-delivery-id"]).toBe(received[0]!.body.deliveryId);
    expect((await journal()).at(-1)).toMatchObject({ event: "delivered", status: 200 });
  });

  it("binds every re-wait to the turn the first wait reported", async () => {
    const turnIds: Array<string | undefined> = [];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_send_prompt",
      context: null,
      waitForAgent: async (input) => {
        turnIds.push(input.turnId);
        return turnIds.length < 3
          ? result({ status: "running", finished: false, timedOut: true, turnId: "turn-7" })
          : result({ turnId: "turn-7" });
      },
    });
    expect(turnIds).toEqual([undefined, "turn-7", "turn-7"]);
    expect(received[0]!.body).toMatchObject({ agent: { turnId: "turn-7" } });
  });

  it("an armed turnId is bound from the first wait", async () => {
    const turnIds: Array<string | undefined> = [];
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      turnId: "turn-from-send",
      tool: "fleet_send_prompt",
      context: null,
      waitForAgent: async (input) => {
        turnIds.push(input.turnId);
        return result({ turnId: input.turnId ?? null });
      },
    });
    expect(turnIds).toEqual(["turn-from-send"]);
  });

  it("group: one group event once every agent finished; needs_permission still posts per agent", async () => {
    let blocked = false;
    await notifier().armGroup({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      groupId: "grp_1",
      agents: [
        { agentId: "a", turnId: "t-a" },
        { agentId: "b", turnId: "t-b" },
      ],
      perAgent: false,
      tool: "fleet_notify_on_finish",
      context: "batch-3",
      waitForAgent: async (input) => {
        // b blocks on a permission once, then both finish.
        if (input.agentId === "b" && !blocked) {
          blocked = true;
          return result({
            agentId: "b",
            status: "permission",
            finished: false,
            needsPermission: true,
            turnId: "t-b",
          });
        }
        return result({ agentId: input.agentId, turnId: input.turnId ?? null });
      },
    });
    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.needs_permission",
      "paseo.agents.group_finished",
    ]);
    expect(received.at(-1)!.body).toMatchObject({
      groupId: "grp_1",
      context: "batch-3",
      agents: [
        { id: "a", turnId: "t-a", status: "idle" },
        { id: "b", turnId: "t-b", status: "idle" },
      ],
    });
  });

  it("group: a member a peer closed mid-run is reported at the end of its resumed run", async () => {
    await notifier().armGroup({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      groupId: "grp_peer",
      agents: [
        { agentId: "a", turnId: "t-a" },
        { agentId: "b", host: "macbook", turnId: "t-b" },
      ],
      perAgent: false,
      tool: "fleet_notify_on_finish",
      context: null,
      waitForAgent: async (input) => {
        if (input.agentId === "a") return result({ agentId: "a", turnId: "t-a" });
        if (input.turnId === "t-b")
          return result({ agentId: "b", status: "closed", turnId: "t-b" });
        if (input.turnId === undefined) {
          return result({
            agentId: "b",
            status: "running",
            finished: false,
            timedOut: true,
            turnId: "t-b2",
          });
        }
        return result({ agentId: "b", turnId: "t-b2", lastMessage: "B report." });
      },
    });
    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.interrupted",
      "paseo.agents.group_finished",
    ]);
    expect(received[1]!.body).toMatchObject({
      agents: [
        { id: "a", turnId: "t-a", reason: "finished" },
        { id: "b", turnId: "t-b2", reason: "finished", lastMessage: "B report." },
      ],
    });
  });

  it("group with perAgent leaves permission asks to the per-agent watches", async () => {
    let calls = 0;
    await notifier().armGroup({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      groupId: "grp_2",
      agents: [{ agentId: "a" }],
      perAgent: true,
      tool: "fleet_notify_on_finish",
      context: null,
      waitForAgent: async (input) => {
        calls += 1;
        return calls === 1
          ? result({
              agentId: input.agentId,
              status: "permission",
              finished: false,
              needsPermission: true,
            })
          : result({ agentId: input.agentId });
      },
    });
    expect(received.map((r) => r.body.type)).toEqual(["paseo.agents.group_finished"]);
  });

  it("group: the group event survives a restart, keeping members that ended before it", async () => {
    // a finishes before the shutdown; b's run is cut by it.
    const aEnded = Promise.withResolvers<void>();
    const shutdownClose = Promise.withResolvers<FleetAgentWaitResult>();
    const before = daemon({ localAgents: localAgents(neverStarts) });
    const armed = before.armGroup({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      groupId: "grp_restart",
      agents: [
        { agentId: "a", turnId: "t-a" },
        { agentId: "b", turnId: "t-b" },
      ],
      perAgent: false,
      tool: "fleet_notify_on_finish",
      context: "batch-9",
      waitForAgent: async (input) => {
        if (input.agentId === "b") return shutdownClose.promise;
        aEnded.resolve();
        return result({ agentId: "a", turnId: "t-a", lastMessage: "A done." });
      },
    });
    await aEnded.promise;
    await new Promise((resolve) => setImmediate(resolve));
    await before.suspend();
    shutdownClose.resolve(result({ agentId: "b", status: "closed", turnId: "t-b" }));
    await armed;
    expect(received).toHaveLength(0);

    const resumed = Promise.withResolvers<RunStart>();
    const resumeWaits: string[] = [];
    const after = daemon({
      localAgents: localAgents((agentId) => {
        resumeWaits.push(agentId);
        return resumed.promise;
      }),
    });
    const { restored, settled } = await after.restore(async () => ({
      target: { url },
      waitForAgent: async (input) => {
        expect(input).toMatchObject({ agentId: "b", turnId: "t-b2" });
        return result({ agentId: "b", turnId: "t-b2", lastMessage: "B done." });
      },
    }));
    expect(restored).toBe(1);
    expect(resumeWaits).toEqual(["b"]);
    resumed.resolve({ local: true, turnId: "t-b2" });
    await settled;

    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agents.group_finished",
      groupId: "grp_restart",
      context: "batch-9",
      agents: [
        { id: "a", turnId: "t-a", reason: "finished", lastMessage: "A done." },
        { id: "b", turnId: "t-b2", reason: "finished", lastMessage: "B done." },
      ],
    });
    expect((await journal()).map((entry) => entry.event)).toEqual([
      "group_armed",
      "member_ended",
      "suspended",
      "restored",
      "resumed",
      "member_ended",
      "fired",
      "delivered",
    ]);
    const again = await daemon({}).restore(async () => {
      throw new Error("a delivered group is never restored");
    });
    expect(again.restored).toBe(0);
  });

  it("group: sends again a group event the restart cut off mid-retry", async () => {
    statuses = [503];
    const before = daemon({ retryDelaysMs: [60_000] });
    const armed = before.armGroup({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      groupId: "grp_retry",
      agents: [{ agentId: "a", turnId: "t-a" }],
      perAgent: false,
      tool: "fleet_notify_on_finish",
      context: null,
      waitForAgent: async () => result({ agentId: "a", turnId: "t-a" }),
    });
    await firstRequest.promise;
    await before.suspend();
    await armed;

    const { settled } = await daemon({}).restore(async () => ({
      target: { url },
      waitForAgent: async () => {
        throw new Error("a fired group event is resent, not re-watched");
      },
    }));
    await settled;

    expect(received).toHaveLength(2);
    expect(received[1]!.body).toEqual(received[0]!.body);
    expect((await journal()).at(-1)).toMatchObject({
      event: "delivered",
      watchId: "grp_retry",
      status: 200,
    });
  });

  it("a send that joins the turn a watch follows does not post that turn's end twice", async () => {
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const subject = notifier();
    const arm = (tool: string) =>
      subject.arm({
        client: "grok-bot",
        targetRef: { name: "grok-bot" },
        target: { url },
        agentId: "agent-1",
        turnId: "turn-1",
        tool,
        context: "essay-42",
        waitForAgent: () => runEnds.promise,
      });
    const created = arm("fleet_create_agent");
    // A live steer reports the turn already running.
    const steered = arm("fleet_send_prompt");
    runEnds.resolve(result({ turnId: "turn-1" }));
    await Promise.all([created, steered]);
    expect(received.map((r) => r.body.type)).toEqual(["paseo.agent.finished"]);
  });

  it("a persistent entry and a call naming the same target this turn deliver once, with the call's context", async () => {
    for (const persistentFirst of [true, false]) {
      received = [];
      const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
      const subject = notifier();
      const arm = (persistent: boolean) =>
        subject.arm({
          client: persistent ? "persistent-notify" : "grok-bot",
          targetRef: { name: "n8n-wren" },
          target: { url },
          agentId: "agent-1",
          turnId: "turn-1",
          tool: persistent ? "persistentNotify" : "fleet_send_prompt",
          context: persistent ? '{"chat":1}' : '{"chat":1,"messageId":"m9"}',
          waitForAgent: () => runEnds.promise,
          ...(persistent ? { persistent: true } : {}),
        });
      const watches = persistentFirst ? [arm(true), arm(false)] : [arm(false), arm(true)];
      runEnds.resolve(result({ turnId: "turn-1" }));
      await Promise.all(watches);
      expect(received.map((r) => [r.body.client, r.body.context])).toEqual([
        ["grok-bot", '{"chat":1,"messageId":"m9"}'],
      ]);
    }
  });

  // One run of agent-1's turn-1, watched for whoever calls; end() ends it.
  const watchedTurn = (subject = notifier()) => {
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    return {
      ask: (context: string | null, name = "grok-bot", extra: { persistent?: boolean } = {}) =>
        subject.arm({
          client: extra.persistent ? "persistent-notify" : "grok-bot",
          targetRef: { name },
          target: { url },
          agentId: "agent-1",
          turnId: "turn-1",
          tool: "fleet_send_prompt",
          context,
          waitForAgent: () => runEnds.promise,
          ...extra,
        }),
      end: () => runEnds.resolve(result({ turnId: "turn-1" })),
    };
  };

  it("five steers for one receiver send one report with every context, in order, once each", async () => {
    const turn = watchedTurn();
    const calls = ["plan", "own skill", null, "plan", "shared page"].map((context) =>
      turn.ask(context),
    );
    turn.end();
    await Promise.all(calls);
    expect(received.map((r) => [r.body.context, r.body.contexts])).toEqual([
      ["shared page", ["plan", "own skill", "shared page"]],
    ]);
  });

  it("an agent receiver reads one line per context", async () => {
    const deliveries: McpAgentDelivery[] = [];
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const subject = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      deliverToAgent: async (delivery) => {
        deliveries.push(delivery);
      },
    });
    const calls = ["PR 12", "PR 12,\nthen the docs"].map((context) =>
      subject.arm({
        client: "grok-bot",
        targetRef: { agent: "boss-1" },
        target: { kind: "agent", agentId: "boss-1" },
        agentId: "agent-1",
        turnId: "turn-1",
        tool: "fleet_send_prompt",
        context,
        waitForAgent: () => runEnds.promise,
      }),
    );
    runEnds.resolve(result({ turnId: "turn-1" }));
    await Promise.all(calls);
    expect(deliveries.map((delivery) => delivery.prompt)).toEqual([
      "Agent agent-1 (Essay writer) finished its turn.\n\n" +
        "Your contexts:\n- PR 12\n- PR 12, then the docs\n\nIts last message:\nDone.",
    ]);
  });

  it("past the limit an event keeps the latest contexts and counts the rest", async () => {
    const turn = watchedTurn();
    const calls = Array.from({ length: 23 }, (_, index) => turn.ask(`c${index}`));
    turn.end();
    await Promise.all(calls);
    expect(received).toHaveLength(1);
    const contexts = received[0]!.body.contexts as string[];
    expect([contexts.length, contexts[0], contexts.at(-1)]).toEqual([20, "c3", "c22"]);
    expect(received[0]!.body.contextsOmitted).toBe(3);
  });

  it("two receivers steering into one turn each get one report with their own contexts", async () => {
    const turn = watchedTurn();
    const calls = [
      turn.ask("a1"),
      turn.ask("b1", "n8n-reviews"),
      turn.ask("a2"),
      turn.ask("b2", "n8n-reviews"),
    ];
    turn.end();
    await Promise.all(calls);
    expect(received.map((r) => [r.body.notifyTarget, r.body.contexts]).sort()).toEqual([
      ["grok-bot", ["a1", "a2"]],
      ["n8n-reviews", ["b1", "b2"]],
    ]);
  });

  it("a persistent entry's context counts only when no call gave one", async () => {
    const turn = watchedTurn();
    const calls = [turn.ask("standing", "grok-bot", { persistent: true }), turn.ask(null)];
    turn.end();
    await Promise.all(calls);
    expect(received.map((r) => [r.body.client, r.body.context])).toEqual([
      ["grok-bot", "standing"],
    ]);
  });

  it("a call that arrives while the turn's report goes out gets its own; one with nothing new does not", async () => {
    const turn = watchedTurn();
    // The report fails once, so it is still being delivered when the late calls arrive.
    statuses = [503];
    const first = turn.ask("early");
    turn.end();
    await firstRequest.promise;
    const late = [
      turn.ask("late"),
      turn.ask("early"),
      turn.ask("standing", "grok-bot", { persistent: true }),
    ];
    await Promise.all([first, ...late]);
    // The late call is closed by its own delivery, so the same request again adds nothing.
    await turn.ask("late");
    const byDelivery = new Map(received.map((r) => [r.body.deliveryId, r.body.contexts]));
    expect([...byDelivery.values()]).toEqual([["early"], ["late"]]);
  });

  it("a call for the next turn gets that turn's report", async () => {
    const subject = notifier();
    const arm = (turnId: string, context: string) =>
      subject.arm({
        client: "grok-bot",
        targetRef: { name: "grok-bot" },
        target: { url },
        agentId: "agent-1",
        turnId,
        tool: "fleet_send_prompt",
        context,
        waitForAgent: async (input) => result({ turnId: input.turnId ?? null }),
      });
    await Promise.all([arm("turn-1", "one"), arm("turn-2", "two")]);
    const report = (turnId: string, context: string) =>
      expect.objectContaining({
        contexts: [context],
        agent: expect.objectContaining({ turnId }),
      });
    expect(received).toHaveLength(2);
    expect(received.map((r) => r.body)).toEqual(
      expect.arrayContaining([report("turn-1", "one"), report("turn-2", "two")]),
    );
  });

  it("a persistent entry's final-only watch streams once a call that takes messages joins", async () => {
    let emit: ((message: McpAssistantMessage) => void) | null = null;
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const subject = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      localAgents: {
        ...localAgents(neverStarts),
        subscribeAssistantMessages: (_agentId, onMessage) => {
          emit = onMessage;
          return () => {
            emit = null;
          };
        },
      },
    });
    const arm = (extra: { persistent?: boolean; messages?: "final" }) =>
      subject.arm({
        client: "grok-bot",
        targetRef: { name: "n8n-wren" },
        target: { url, intermediateMessages: true, messageBatchMs: 0 },
        agentId: "agent-1",
        turnId: "turn-1",
        tool: "fleet_send_prompt",
        context: null,
        waitForAgent: () => runEnds.promise,
        ...extra,
      });
    const standing = arm({ persistent: true, messages: "final" });
    await sleep(0);
    expect(emit).toBeNull();
    await arm({});
    emit!({ turnId: "turn-1", seq: 1, text: "On it.", at: "t1" });
    runEnds.resolve(result({ turnId: "turn-1" }));
    await standing;
    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.message",
      "paseo.agent.finished",
    ]);
    expect(emit).toBeNull();
  });

  it("a watch restored into the resumed turn joins the one that turn's start armed", async () => {
    const before = daemon({ localAgents: localAgents(neverStarts) });
    const armOn = (
      subject: McpFinishNotifier,
      turnId: string,
      context: string,
      waitForAgent: McpClientBinding["waitForAgent"],
      persistent = false,
    ) =>
      subject.arm({
        client: "grok-bot",
        targetRef: { name: "grok-bot" },
        target: { url },
        agentId: "agent-1",
        turnId,
        tool: "fleet_send_prompt",
        context,
        waitForAgent,
        ...(persistent ? { persistent: true } : {}),
      });
    const never = () => Promise.withResolvers<FleetAgentWaitResult>().promise;
    const calls = [
      armOn(before, "turn-1", "standing", never, true),
      armOn(before, "turn-1", "first", never),
      armOn(before, "turn-1", "second", never),
    ];
    await before.suspend();
    await Promise.all(calls);

    const suspendedJournal = await readFile(journalPath, "utf8");

    // The resumed turn's start arms the persistent entry while the restored watch hears of it:
    // whichever is first, one of the two reports.
    for (let ticks = 0; ticks < 10; ticks += 1) {
      received = [];
      await writeFile(journalPath, suspendedJournal);
      const resumed = Promise.withResolvers<RunStart>();
      const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
      const after = daemon({ localAgents: localAgents(() => resumed.promise) });
      const { restored, settled } = await after.restore(async () => ({
        target: { url },
        waitForAgent: () => runEnds.promise,
      }));
      expect(restored).toBe(1);
      resumed.resolve({ local: true, turnId: "turn-2" });
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
      const standing = armOn(after, "turn-2", "standing", () => runEnds.promise, true);
      await sleep(0);
      runEnds.resolve(result({ turnId: "turn-2" }));
      await Promise.all([settled, standing]);
      expect(received.map((r) => [r.body.context, r.body.contexts])).toEqual([
        ["second", ["first", "second"]],
      ]);
    }
    const again = await daemon({}).restore(async () => {
      throw new Error("a merged watch is never restored");
    });
    expect(again.restored).toBe(0);
  });

  it("a persistent entry streams messages only when both it and its target take them", async () => {
    const streamed = async (messages: "final" | "all", intermediateMessages: boolean) => {
      received = [];
      let emit: ((message: McpAssistantMessage) => void) | null = null;
      const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
      const armed = createMcpFinishNotifier({
        resolveSecret: async (value) => value,
        logger: pino({ level: "silent" }),
        pollMs: 0,
        retryDelaysMs: [0],
        messageRetryDelaysMs: [0],
        localAgents: {
          ...localAgents(neverStarts),
          subscribeAssistantMessages: (_agentId, onMessage) => {
            emit = onMessage;
            return () => {
              emit = null;
            };
          },
        },
      }).arm({
        client: "persistent-notify",
        targetRef: { name: "n8n-wren" },
        target: { url, intermediateMessages, messageBatchMs: 0 },
        agentId: "agent-1",
        turnId: "turn-1",
        tool: "persistentNotify",
        context: null,
        persistent: true,
        messages,
        waitForAgent: () => runEnds.promise,
      });
      await sleep(0);
      emit?.({ turnId: "turn-1", seq: 1, text: "On it.", at: "t1" });
      await sleep(10);
      runEnds.resolve(result({ turnId: "turn-1", lastMessage: "Done." }));
      await armed;
      return received.map((r) => r.body.type);
    };
    expect(await streamed("all", true)).toEqual(["paseo.agent.message", "paseo.agent.finished"]);
    expect(await streamed("final", true)).toEqual(["paseo.agent.finished"]);
    // The target's configuration is the ceiling.
    expect(await streamed("all", false)).toEqual(["paseo.agent.finished"]);
  });

  it("keeps the answer to a side thread from a persistent target, not from a call's", async () => {
    const deliveries = async (persistent: boolean, stays: boolean) => {
      received = [];
      await createMcpFinishNotifier({
        resolveSecret: async (value) => value,
        logger: pino({ level: "silent" }),
        pollMs: 0,
        retryDelaysMs: [0],
        localAgents: { ...localAgents(neverStarts), staysInThreads: async () => stays },
      }).arm({
        client: "persistent-notify",
        targetRef: { name: "n8n-wren" },
        target: { url },
        agentId: "agent-1",
        turnId: "turn-1",
        tool: "persistentNotify",
        context: null,
        ...(persistent ? { persistent: true } : {}),
        waitForAgent: async () => result({ turnId: "turn-1", lastMessage: "Done" }),
      });
      return received.length;
    };
    expect(await deliveries(true, true)).toBe(0);
    expect(await deliveries(true, false)).toBe(1);
    expect(await deliveries(false, true)).toBe(1);
  });

  it("signs the body with the target's vault secret into X-Paseo-Signature-256", async () => {
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "n8n-reviews" },
      target: { url, signingSecret: "aside://me@x/item1" },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => result({}),
    });
    const [request] = received;
    expect(request!.body).toMatchObject({ client: "grok-bot", notifyTarget: "n8n-reviews" });
    const expected = createHmac("sha256", "crsr_secret")
      .update(JSON.stringify(request!.body))
      .digest("hex");
    expect(request!.headers["x-paseo-signature-256"]).toBe(`sha256=${expected}`);
  });

  it("restores a watch to the target it was armed for after a restart", async () => {
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const before = daemon({});
    void before.arm({
      client: "grok-bot",
      targetRef: { name: "n8n-reviews" },
      target: { url: "http://127.0.0.1:1/unused" },
      agentId: "agent-1",
      turnId: "turn-1",
      tool: "fleet_create_agent",
      context: "pr-7",
      waitForAgent: () => runEnds.promise,
    });
    await before.suspend();

    const resolved: Array<[string, unknown]> = [];
    const after = daemon({});
    const { restored, settled } = await after.restore(async (client, ref) => {
      resolved.push([client, ref]);
      return ref && "name" in ref && ref.name === "n8n-reviews"
        ? { target: { url }, waitForAgent: async () => result({ turnId: "turn-1" }) }
        : null;
    });
    expect(restored).toBe(1);
    await settled;
    expect(resolved).toEqual([["grok-bot", { name: "n8n-reviews" }]]);
    expect(received.map((r) => r.body.notifyTarget)).toEqual(["n8n-reviews"]);
  });

  it("sends a target only the events it takes; a skipped finish ends the watch unsent", async () => {
    const permissionThenFinish = () => {
      let calls = 0;
      return async () => {
        calls += 1;
        return calls === 1
          ? result({ status: "permission", finished: false, needsPermission: true })
          : result({});
      };
    };
    const subject = daemon({});
    await subject.arm({
      client: "grok-bot",
      targetRef: { name: "finish-only" },
      target: { url, events: ["finished"] },
      agentId: "agent-1",
      tool: "fleet_send_prompt",
      context: "a",
      waitForAgent: permissionThenFinish(),
    });
    await subject.arm({
      client: "grok-bot",
      targetRef: { name: "permission-only" },
      target: { url, events: ["needs_permission"] },
      agentId: "agent-2",
      tool: "fleet_send_prompt",
      context: "b",
      waitForAgent: permissionThenFinish(),
    });
    expect(received.map((r) => [r.body.type, r.body.context])).toEqual([
      ["paseo.agent.finished", "a"],
      ["paseo.agent.needs_permission", "b"],
    ]);
    // The skipped finish is settled: a restart does not send it.
    await subject.suspend();
    const { restored } = await daemon({}).restore(async () => null);
    expect(restored).toBe(0);
  });

  it("sends the full final message, however long", async () => {
    const long = "x".repeat(20_000);
    await notifier().arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: null,
      waitForAgent: async () => result({ lastMessage: long }),
    });
    expect(received[0]!.body).toMatchObject({ agent: { lastMessage: long } });
  });

  it("streams intermediate messages in order before the finish, which says what it already sent", async () => {
    let emit: ((message: McpAssistantMessage) => void) | null = null;
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const subject = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      retryDelaysMs: [0],
      messageRetryDelaysMs: [0],
      localAgents: {
        ...localAgents(neverStarts),
        subscribeAssistantMessages: (_agentId, onMessage) => {
          emit = onMessage;
          return () => {
            emit = null;
          };
        },
      },
    });
    const armed = subject.arm({
      client: "grok-bot",
      targetRef: { name: "n8n-wren" },
      target: { url, intermediateMessages: true, messageBatchMs: 0 },
      agentId: "agent-1",
      turnId: "turn-1",
      tool: "fleet_send_prompt",
      context: "chat-9",
      waitForAgent: () => runEnds.promise,
    });
    await sleep(0);
    emit!({ turnId: "turn-1", seq: 3, text: "On it.", at: "t1" });
    // Another turn's message is not this watch's.
    emit!({ turnId: "turn-0", seq: 1, text: "old", at: "t0" });
    emit!({ turnId: "turn-1", seq: 7, text: "Found the bug.", at: "t2" });
    await sleep(10);
    runEnds.resolve(result({ turnId: "turn-1", lastMessage: "Found the bug." }));
    await armed;
    expect(emit).toBeNull();
    expect(received.map((r) => r.body.type)).toEqual([
      "paseo.agent.message",
      "paseo.agent.message",
      "paseo.agent.finished",
    ]);
    expect(received.slice(0, 2).map((r) => r.body.messages)).toEqual([
      [{ seq: 3, text: "On it.", at: "t1" }],
      [{ seq: 7, text: "Found the bug.", at: "t2" }],
    ]);
    expect(received[0]!.body).toMatchObject({
      notifyTarget: "n8n-wren",
      context: "chat-9",
      agent: { id: "agent-1", turnId: "turn-1" },
    });
    expect(received[2]!.body).toMatchObject({ messagesSent: 2, lastMessageSent: true });
  });

  // An agent whose finished texts the test hands to the watch.
  function streamedAgent(
    options: Pick<McpFinishLocalAgents, "waitForRunStart"> & Partial<McpFinishLocalAgents>,
  ) {
    let emit: ((message: McpAssistantMessage) => void) | null = null;
    return {
      says: (seq: number, text: string) => emit!({ turnId: "turn-1", seq, text, at: `t${seq}` }),
      local: {
        ...localAgents(options.waitForRunStart),
        ...options,
        subscribeAssistantMessages: (_agentId, onMessage) => {
          emit = onMessage;
          return () => undefined;
        },
      } satisfies McpFinishLocalAgents,
    };
  }
  const streaming = (messageBatchMs: number) => ({
    client: "grok-bot",
    targetRef: { name: "n8n-wren" },
    target: { url, intermediateMessages: true, messageBatchMs },
    agentId: "agent-1",
    turnId: "turn-1",
    tool: "fleet_send_prompt",
    context: null,
  });
  const sentTexts = () =>
    received.flatMap(({ body }) =>
      body.type === "paseo.agent.message"
        ? (body.messages as McpAssistantMessage[]).map(({ text }) => text)
        : [],
    );

  it("leaves a last text that still waits for its batch to the finish", async () => {
    const agent = streamedAgent({ waitForRunStart: neverStarts });
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const armed = daemon({ localAgents: agent.local }).arm({
      ...streaming(60_000),
      waitForAgent: () => runEnds.promise,
    });
    await sleep(0);
    agent.says(3, "On it.");
    agent.says(7, "Fixed.");
    runEnds.resolve(result({ turnId: "turn-1", lastMessage: "Fixed." }));
    await armed;
    expect(sentTexts()).toEqual(["On it."]);
    expect(received.at(-1)!.body).toMatchObject({
      type: "paseo.agent.finished",
      messagesSent: 1,
      lastMessageSent: false,
      agent: { lastMessage: "Fixed." },
    });
  });

  it("sends the last text of a failed turn before the error", async () => {
    const agent = streamedAgent({ waitForRunStart: neverStarts });
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const armed = daemon({ localAgents: agent.local }).arm({
      ...streaming(60_000),
      waitForAgent: () => runEnds.promise,
    });
    await sleep(0);
    agent.says(3, "Trying again.");
    runEnds.resolve(
      result({
        turnId: "turn-1",
        status: "error",
        error: "overloaded",
        lastMessage: "Trying again.",
      }),
    );
    await armed;
    expect(sentTexts()).toEqual(["Trying again."]);
    expect(received.at(-1)!.body).toMatchObject({ reason: "errored", lastMessageSent: true });
  });

  it("does not send the word that closes a side thread", async () => {
    const agent = streamedAgent({
      waitForRunStart: neverStarts,
      closesThread: async (_agentId, _turnId, { text }) => text === "Done",
    });
    const runEnds = Promise.withResolvers<FleetAgentWaitResult>();
    const armed = daemon({ localAgents: agent.local }).arm({
      ...streaming(0),
      waitForAgent: () => runEnds.promise,
    });
    await sleep(0);
    agent.says(3, "Done");
    agent.says(5, "The tests are green.");
    await sleep(20);
    runEnds.resolve(result({ turnId: "turn-1", lastMessage: "The tests are green." }));
    await armed;
    expect(sentTexts()).toEqual(["The tests are green."]);
  });

  it.each([
    { name: "held for its batch", messageBatchMs: 60_000, statuses: [] },
    { name: "cut off mid-retry", messageBatchMs: 0, statuses: [503] },
  ])("sends a text $name at the restart once, before the agent resumes", async (when) => {
    statuses = [...when.statuses];
    const agent = streamedAgent({ waitForRunStart: neverStarts });
    const before = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      journalPath,
      pollMs: 0,
      messageRetryDelaysMs: [60_000],
      localAgents: agent.local,
    });
    const armed = before.arm({
      ...streaming(when.messageBatchMs),
      waitForAgent: () => Promise.withResolvers<FleetAgentWaitResult>().promise,
    });
    await sleep(0);
    agent.says(3, "Waiting for the subagent.");
    if (when.statuses.length > 0) await firstRequest.promise;
    // Completed in the last moment before the shutdown.
    else agent.says(4, "It is slow.");
    await sleep(20);
    await before.suspend();
    await armed;
    const attempts = received.splice(0);
    expect(attempts).toHaveLength(when.statuses.length);

    const lastText = when.statuses.length > 0 ? "Waiting for the subagent." : "It is slow.";
    const restarted = Promise.withResolvers<RunStart>();
    const resumed = streamedAgent({ waitForRunStart: () => restarted.promise });
    const binding: McpClientBinding = {
      target: { url, intermediateMessages: true, messageBatchMs: 0 },
      waitForAgent: async () => result({ turnId: "turn-1", lastMessage: lastText }),
    };
    const after = daemon({ localAgents: resumed.local });
    const { settled } = await after.restore(async () => binding);
    await expect.poll(() => received.length, { timeout: 10_000 }).toBe(1);
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agent.message",
      agent: { id: "agent-1", turnId: "turn-1" },
    });
    expect((received[0]!.body.messages as McpAssistantMessage[])[0]).toEqual({
      seq: 3,
      text: "Waiting for the subagent.",
      at: "t3",
    });
    if (attempts[0]) expect(received[0]!.body).toEqual(attempts[0].body);
    // The end that follows knows the text is out.
    restarted.resolve({ local: true, turnId: "turn-1" });
    await settled;
    expect(received).toHaveLength(2);
    expect(received[1]!.body).toMatchObject({
      type: "paseo.agent.finished",
      lastMessageSent: true,
    });

    // A second restart has nothing left to send.
    const { restored } = await daemon({}).restore(async () => binding);
    expect(restored).toBe(0);
  });

  it("delivers to an agent target as a prompt, retrying until it lands", async () => {
    const deliveries: McpAgentDelivery[] = [];
    let attempts = 0;
    const subject = createMcpFinishNotifier({
      resolveSecret: async (value) => value,
      logger: pino({ level: "silent" }),
      pollMs: 0,
      retryDelaysMs: [0, 0],
      deliverToAgent: async (delivery) => {
        attempts += 1;
        if (attempts === 1) throw new Error("not reachable yet");
        deliveries.push(delivery);
      },
    });
    await subject.arm({
      client: "grok-bot",
      targetRef: { agent: "boss-1" },
      target: { kind: "agent", agentId: "boss-1" },
      agentId: "agent-1",
      tool: "fleet_create_agent",
      context: "review PR 12",
      waitForAgent: async () => result({ lastMessage: "LGTM with one nit." }),
    });
    expect(attempts).toBe(2);
    expect(received).toHaveLength(0);
    expect(deliveries).toEqual([
      {
        agentId: "boss-1",
        aboutAgentId: "agent-1",
        aboutTitle: "Essay writer",
        event: "finished",
        prompt:
          "Agent agent-1 (Essay writer) finished its turn.\n\nYour context: review PR 12\n\n" +
          "Its last message:\nLGTM with one nit.",
      },
    ]);
  });

  it("a prompt queued behind the running turn reports the turn it starts, not the running one", async () => {
    const starts: Array<string | undefined> = [];
    const waits: Array<string | undefined> = [];
    const subject = daemon({
      localAgents: localAgents(async (_agentId, _signal, notTurnId) => {
        starts.push(notTurnId);
        return { local: true, turnId: "turn-2" };
      }),
    });
    await subject.arm({
      client: "grok-bot",
      targetRef: { name: "grok-bot" },
      target: { url },
      agentId: "agent-1",
      nextTurnAfter: "turn-1",
      tool: "fleet_send_prompt",
      context: null,
      waitForAgent: async (input) => {
        waits.push(input.turnId);
        return result({ turnId: input.turnId ?? null });
      },
    });
    expect(starts).toEqual(["turn-1"]);
    expect(waits).toEqual(["turn-2"]);
    expect(received[0]!.body).toMatchObject({ agent: { turnId: "turn-2" } });
  });

  it("posts paseo.agent.status_reported when the agent reports status", async () => {
    awaitedCount = 1;
    let listener: ((event: unknown) => void) | null = null;
    notifier().armStatusReport({
      client: "grok-bot",
      target: { url },
      requestId: "req-123",
      agentId: "agent-1",
      host: "dev",
      title: "My Worker",
      context: "my-context",
      waitForAgent: async () => ({ status: "running", finished: false, timedOut: true }),
      subscribeSelfReports: (fn) => {
        listener = fn as (event: unknown) => void;
        return () => {
          listener = null;
        };
      },
    });
    expect(listener).not.toBeNull();
    listener!({
      agentId: "agent-1",
      source: "self",
      kind: "milestone",
      headline: "Found the bug",
      ts: "2026-10-13T18:00:00.000Z",
    });
    await countReached.promise;
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toEqual({
      type: "paseo.agent.status_reported",
      deliveryId: received[0]!.headers["x-paseo-delivery-id"],
      requestId: "req-123",
      agentId: "agent-1",
      title: "My Worker",
      host: "dev",
      status: "working",
      headline: "Found the bug",
      reportedAt: "2026-10-13T18:00:00.000Z",
      context: "my-context",
    });
  });

  it("fires status_reported only for the requesting sender and only once per request", async () => {
    awaitedCount = 2;
    let listener: ((event: unknown) => void) | null = null;
    const n = notifier();
    n.armStatusReport({
      client: "client-a",
      target: { url },
      requestId: "req-a",
      agentId: "agent-1",
      host: "dev",
      title: "Worker A",
      context: "ctx-a",
      waitForAgent: async () => ({ status: "running", finished: false, timedOut: true }),
      subscribeSelfReports: (fn) => {
        listener = fn as (event: unknown) => void;
        return () => {};
      },
    });
    n.armStatusReport({
      client: "client-b",
      target: { url },
      requestId: "req-b",
      agentId: "agent-1",
      host: "dev",
      title: "Worker B",
      context: "ctx-b",
      waitForAgent: async () => ({ status: "running", finished: false, timedOut: true }),
      subscribeSelfReports: (fn) => {
        const prev = listener;
        listener = (event) => {
          prev?.(event);
          (fn as (event: unknown) => void)(event);
        };
        return () => {};
      },
    });
    listener!({
      agentId: "agent-1",
      source: "self",
      kind: "finished",
      headline: "Work done",
      ts: "2026-10-13T18:05:00.000Z",
    });
    await countReached.promise;
    expect(received).toHaveLength(2);
    expect(received.map((r) => r.body.requestId).sort()).toEqual(["req-a", "req-b"]);
    expect(received.map((r) => r.body.context).sort()).toEqual(["ctx-a", "ctx-b"]);

    // Subsequent report does not fire again (only once per request)
    listener!({
      agentId: "agent-1",
      source: "self",
      kind: "milestone",
      headline: "Another report",
      ts: "2026-10-13T18:06:00.000Z",
    });
    await sleep(50);
    expect(received).toHaveLength(2);
  });

  it("posts status_reported with status no_report when 5-min timeout fires", async () => {
    awaitedCount = 1;
    notifier().armStatusReport({
      client: "grok-bot",
      target: { url },
      requestId: "req-timeout",
      agentId: "agent-1",
      host: "dev",
      title: "Worker",
      timeoutMs: 50,
      waitForAgent: async () => ({ status: "running", finished: false, timedOut: true }),
    });
    await countReached.promise;
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agent.status_reported",
      requestId: "req-timeout",
      agentId: "agent-1",
      host: "dev",
      status: "no_report",
      headline: "",
    });
  });

  it("posts status_reported with status no_report when turn ends first without report", async () => {
    awaitedCount = 1;
    notifier().armStatusReport({
      client: "grok-bot",
      target: { url },
      requestId: "req-ended",
      agentId: "agent-1",
      host: "dev",
      title: "Worker",
      turnId: "turn-1",
      timeoutMs: 10_000,
      waitForAgent: async () => ({ status: "idle", finished: true, timedOut: false }),
    });
    await countReached.promise;
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({
      type: "paseo.agent.status_reported",
      requestId: "req-ended",
      agentId: "agent-1",
      host: "dev",
      status: "no_report",
      headline: "",
    });
  });
});

describe("createMcpFinishLocalAgents.subscribeAssistantMessages", () => {
  // An agent whose rows the test writes; `endsMessages` is what its provider can tell.
  function relay({ endsMessages }: { endsMessages: boolean }) {
    let listener: ((event: AgentManagerEvent) => void) | null = null;
    const local = createMcpFinishLocalAgents({
      agentManager: {
        getAgent: () =>
          ({ session: { endsAssistantMessages: endsMessages } }) as ReturnType<
            AgentManager["getAgent"]
          >,
        subscribe: (callback) => {
          listener = callback;
          return () => {
            listener = null;
          };
        },
        fetchTimeline: async () => {
          throw new Error("not read");
        },
      },
      agentStorage: { get: async () => null },
    });
    const messages: McpAssistantMessage[] = [];
    const stop = local.subscribeAssistantMessages!("agent-1", (message) => messages.push(message));
    let seq = 0;
    return {
      messages,
      stop,
      isListening: () => listener !== null,
      timeline(item: AgentTimelineItem) {
        seq += 1;
        listener!({
          type: "agent_stream",
          agentId: "agent-1",
          event: { type: "timeline", provider: "omp", item, turnId: "turn-1" },
          seq,
          timestamp: `t${seq}`,
        });
      },
      messageEnds: (messageId: string, isComplete = true) =>
        listener!({ type: "assistant_message_ended", agentId: "agent-1", messageId, isComplete }),
      turnEnds: () =>
        listener!({
          type: "agent_stream",
          agentId: "agent-1",
          event: { type: "turn_completed", provider: "omp", turnId: "turn-1" },
        }),
    };
  }
  const chunk = (text: string, messageId?: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    ...(messageId ? { messageId } : {}),
  });

  it("emits each finished block of assistant text, never the block the turn ends on", () => {
    const agent = relay({ endsMessages: false });
    agent.timeline(chunk("On it, "));
    agent.timeline(chunk("checking the logs."));
    agent.timeline({ type: "reasoning", text: "thinking" });
    agent.timeline(chunk("Found it."));
    agent.turnEnds();
    expect(agent.messages).toEqual([
      { turnId: "turn-1", seq: 1, text: "On it, checking the logs.", at: "t1" },
    ]);
    agent.stop();
    expect(agent.isListening()).toBe(false);
  });

  it("emits a message once, when its provider says it ended, with no step after it", () => {
    const agent = relay({ endsMessages: true });
    agent.timeline(chunk("Waiting for ", "m1"));
    // Neither ends the text it interrupts.
    agent.timeline({ type: "notification", level: "info", message: "Effort: high" });
    agent.timeline({ type: "user_message", text: "And the tests?" });
    expect(agent.messages).toEqual([]);
    agent.timeline(chunk("the subagent.", "m1"));
    agent.messageEnds("m1");
    const waiting = { turnId: "turn-1", seq: 1, text: "Waiting for the subagent.", at: "t1" };
    expect(agent.messages).toEqual([waiting]);
    agent.timeline({ type: "reasoning", text: "thinking" });
    agent.timeline(chunk("All green.", "m2"));
    agent.messageEnds("m2");
    agent.turnEnds();
    expect(agent.messages).toEqual([
      waiting,
      { turnId: "turn-1", seq: 6, text: "All green.", at: "t6" },
    ]);
  });

  it("never emits a text that was cut off", () => {
    const agent = relay({ endsMessages: true });
    agent.timeline(chunk("The cause is th", "m1"));
    agent.messageEnds("m1", false);
    agent.timeline(chunk("The cause is the cache.", "m2"));
    agent.messageEnds("m2");
    expect(agent.messages.map(({ text }) => text)).toEqual(["The cause is the cache."]);
  });
});

describe("createMcpFinishLocalAgents, texts beside a side thread", () => {
  const call = (name: string): AgentTimelineItem => ({
    type: "tool_call",
    callId: name,
    name,
    status: "completed",
    error: null,
    detail: { type: "plain_text", text: "" },
  });
  const says = (text: string, messageId: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    messageId,
  });
  // Pages of two rows: a long turn must be read to its start.
  function agentWith(items: AgentTimelineItem[]) {
    const rows = items.map((item, index) => ({
      item,
      turnId: "turn-1",
      provider: "omp",
      timestamp: "t",
      seq: index + 1,
      seqStart: index + 1,
      seqEnd: index + 1,
      sourceSeqRanges: [],
      collapsed: [],
    }));
    const local = createMcpFinishLocalAgents({
      agentManager: {
        getAgent: () => null,
        subscribe: () => () => undefined,
        fetchTimeline: async (_agentId, options) => {
          const before = options?.cursor?.seq ?? rows.length + 1;
          const page = rows.filter((row) => row.seqStart < before).slice(-2);
          return {
            epoch: "e",
            direction: options?.direction ?? "tail",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 1, maxSeq: rows.length, nextSeq: rows.length + 1 },
            hasOlder: (page[0]?.seqStart ?? 1) > 1,
            hasNewer: false,
            startSeq: page[0]?.seqStart ?? null,
            endSeq: page.at(-1)?.seqEnd ?? null,
            rows: page,
            retirements: [],
            retirementCount: 0,
            activeSegmentStartSeq: 0,
          };
        },
      },
      agentStorage: { get: async () => null },
    });
    const at = (seq: number): McpAssistantMessage => {
      const item = items[seq - 1]!;
      return {
        turnId: "turn-1",
        seq,
        text: item.type === "assistant_message" ? item.text : "",
        at: "t",
      };
    };
    return {
      closes: (seq: number) => local.closesThread!("agent-1", "turn-1", at(seq)),
      stays: (seq: number) => local.staysInThreads!("agent-1", "turn-1", at(seq)),
    };
  }

  it("knows the closing word also after the user wrote in the chat", async () => {
    const agent = agentWith([
      call("answered_in_thread"),
      says("Let me look.", "m1"),
      call("reply_to_thread"),
      says("Done", "m2"),
      { type: "user_message", text: "And the tests?" },
      says("Green.", "m3"),
      says("Done", "m4"),
    ]);
    expect(await agent.closes(4)).toBe(true);
    // What it writes on the way to the reply belongs to the thread; what it tells the user does not.
    expect(await agent.stays(2)).toBe(true);
    expect(await agent.stays(6)).toBe(false);
    // Here the word answers the user.
    expect(await agent.closes(7)).toBe(false);
  });

  it("lets the word through when no thread was answered", async () => {
    const agent = agentWith([{ type: "user_message", text: "Restart it" }, says("Done", "m1")]);
    expect(await agent.closes(2)).toBe(false);
    expect(await agent.stays(2)).toBe(false);
  });
});
