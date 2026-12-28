import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentWatch, AgentWatchesConfig } from "@getpaseo/protocol/agent-watches";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { N8nApi, N8nNode, N8nRow, N8nRun, N8nWorkflow } from "./n8n-api.js";
import { createAgentWatchService, type AgentWatchService } from "./service.js";

const AGENT = "5f3c0f4e-9b2a-4d6c-8e7a-1b2c3d4e5f6a";
const OTHER = "7a8b9c0d-1e2f-3a4b-5c6d-7e8f9a0b1c2d";
const NOW = Date.parse("2026-12-28T14:30:00Z");

const config: AgentWatchesConfig = {
  hubHost: "prod",
  n8nUrl: "http://127.0.0.1:5678",
  n8nWebUrl: "https://n8n.example",
  apiKey: "aside://me@x/key",
  timeTableId: "time",
  timeHubWorkflowId: "time-hub",
  mailTableId: "mail",
  mailHubWorkflowId: "mail-hub",
  busTableId: "bus",
  busWorkflowId: "bus-flow",
};

const node = (type: string, parameters: Record<string, unknown> = {}): N8nNode => ({
  name: type,
  type: `n8n-nodes-base.${type}`,
  parameters,
});
const wake = node("mcpClient", { tool: { __rl: true, value: "paseo-fleet_send_prompt" } });
const code = (jsCode: string) => node("code", { jsCode });
const cron = (expression: string) =>
  node("scheduleTrigger", { rule: { interval: [{ field: "cronExpression", expression }] } });
const workflow = (id: string, name: string, nodes: N8nNode[], active = true): N8nWorkflow => ({
  id,
  name,
  active,
  createdAt: "2026-12-01T00:00:00.000Z",
  nodes,
  settings: { timezone: "Asia/Kolkata" },
});
const mailRow = (sub: string, label: string): N8nRow => ({
  id: 1,
  createdAt: "2026-12-04T07:15:51.315Z",
  sub_id: sub,
  agent_id: AGENT,
  label,
  instructions: "Read it",
  expires_at: "2027-02-27T18:30:00.000Z",
});

/** An n8n with tables, workflows and runs that tests edit directly. */
function createFakeN8n() {
  const ok = (startedAt = "2026-12-28T14:29:13.000Z"): N8nRun => ({ status: "success", startedAt });
  const fake = {
    down: false,
    workflows: [
      workflow("time-hub", "Agent reminder hub", [node("scheduleTrigger"), wake]),
      workflow("mail-hub", "Gmail watch hub", [node("scheduleTrigger"), wake]),
      workflow("bus-flow", "Agent event bus", [node("webhook")]),
    ],
    tables: { time: [], mail: [], bus: [] } as Record<string, N8nRow[]>,
    runs: new Map<string, N8nRun>([
      ["time-hub", ok()],
      ["mail-hub", ok()],
    ]),
  };
  const matches = (row: N8nRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const guard = () => {
    if (fake.down) throw new Error("connect ECONNREFUSED");
  };
  const api: N8nApi = {
    listWorkflows: async () => (guard(), structuredClone(fake.workflows)),
    lastRun: async (id) => fake.runs.get(id) ?? null,
    archiveWorkflow: async (id) => {
      guard();
      fake.workflows = fake.workflows.filter((entry) => entry.id !== id);
    },
    rows: async (table) => (guard(), structuredClone(fake.tables[table]!)),
    insertRow: async (table, row) => {
      guard();
      fake.tables[table]!.push({ ...row, id: 1, createdAt: new Date(NOW).toISOString() });
    },
    updateRows: async (table, where, data) => {
      guard();
      for (const row of fake.tables[table]!) if (matches(row, where)) Object.assign(row, data);
    },
    deleteRows: async (table, where) => {
      guard();
      fake.tables[table] = fake.tables[table]!.filter((row) => !matches(row, where));
    },
  };
  return { fake, api };
}

describe("agent watches", () => {
  let dir: string;
  let clock: number;
  let changed: string[];
  let services: AgentWatchService[];

  beforeEach(async () => {
    dir = await createTempDir("agent-watches-");
    clock = NOW;
    changed = [];
    services = [];
  });
  afterEach(async () => {
    for (const service of services) service.stop();
    await removeTempDir(dir);
  });

  const open = (overrides: Partial<Parameters<typeof createAgentWatchService>[0]>) => {
    const service = createAgentWatchService({
      filePath: path.join(dir, "agent-watches.json"),
      logger: pino({ level: "silent" }),
      getConfig: () => config,
      resolveSecret: async () => "key",
      isThisHost: () => true,
      peerClient: () => null,
      runOnHub: async () => null,
      onChange: (agentId) => changed.push(agentId),
      now: () => clock,
      ...overrides,
    });
    services.push(service);
    return service;
  };
  const byId = async (service: AgentWatchService): Promise<Record<string, AgentWatch>> =>
    Object.fromEntries((await service.list()).items.map((watch) => [watch.id, watch]));

  test("reads hub rows and workflows of every shape as watches of their agents", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.mail!.push(mailRow("abc-claim", "mail from HDFC about the claim"));
    fake.tables.bus!.push({ id: 1, createdAt: "", workflow_id: "whatsapp" });
    fake.runs.set("whatsapp", { status: "success", startedAt: "2026-12-28T14:00:00.000Z" });
    fake.workflows.push(
      workflow("daily", "Learning: daily nudge", [
        cron("0 15 * * *"),
        node("mcpClient", {
          tool: { value: "paseo-fleet_send_prompt" },
          jsonInput: `={{ JSON.stringify({ agentId: '${AGENT}', prompt: 'x' }) }}`,
        }),
      ]),
      workflow("whatsapp", "[agent wren] WhatsApp reply from the shop", [
        node("webhook"),
        // Only the assigned target counts, not every id the code mentions.
        code(
          `// Paseo watch: the shop answers about the battery\nconst AGENT_ID = '${AGENT}'; const WREN_ID = '${OTHER}';`,
        ),
        wake,
      ]),
      workflow("price", "[agent 7a8b9c0] price", [
        node("scheduleTrigger", {
          rule: { interval: [{ field: "minutes", minutesInterval: 30 }] },
        }),
        node("set", { assignments: { assignments: [{ name: "agent_id", value: OTHER }] } }),
        node("stickyNote", { content: "Paseo watch: the flight gets cheaper\nEnds: 2027-01-31" }),
        wake,
      ]),
      // Wakes agents, but not a fixed one: a dispatcher, not a watch.
      workflow("dispatcher", "PR reviews", [node("webhook"), code("agentId: row.agent_id"), wake]),
      workflow("unrelated", "Backup", [cron("0 3 * * *")]),
    );
    const watches = await byId(open({ createApi: () => api }));

    expect(Object.keys(watches).sort()).toEqual([
      "flow:daily",
      "flow:price",
      "flow:whatsapp",
      "mail:abc-claim",
    ]);
    expect(watches["flow:daily"]).toMatchObject({
      agentId: AGENT,
      kind: "time",
      label: "Learning: daily nudge",
      nextAt: "2026-12-29T09:30:00.000Z",
      frequency: "Every day at 15:00",
      problem: null,
      url: "https://n8n.example/workflow/daily",
    });
    expect(watches["flow:whatsapp"]).toMatchObject({
      agentId: AGENT,
      kind: "event",
      label: "the shop answers about the battery",
      nextAt: null,
      lastRunAt: "2026-12-28T14:00:00.000Z",
    });
    expect(watches["flow:price"]).toMatchObject({
      agentId: OTHER,
      kind: "poll",
      label: "the flight gets cheaper",
      frequency: "Every 30 minutes",
      endsAt: "2027-01-31T00:00:00.000Z",
    });
    expect(watches["mail:abc-claim"]).toMatchObject({
      kind: "mail",
      label: "mail from HDFC about the claim",
      createdAt: "2026-12-04T07:15:51.315Z",
      lastRunAt: "2026-12-28T14:29:13.000Z",
      endsAt: "2027-02-27T18:30:00.000Z",
      problem: null,
    });
  });

  test("a dead watch says why", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.mail!.push(mailRow("works", "a"), mailRow("fails", "b"));
    fake.tables.bus!.push({ id: 1, createdAt: "", workflow_id: "whatsapp" });
    const target = code(`const AGENT_ID = '${AGENT}';`);
    fake.workflows.push(
      workflow("off", "off", [cron("0 9 * * *"), target, wake], false),
      workflow("failed", "failed", [cron("0 9 * * *"), target, wake]),
      workflow("whatsapp", "whatsapp", [node("webhook"), target, wake]),
    );
    fake.runs.set("failed", { status: "error", startedAt: "2026-12-28T03:30:00.000Z" });
    // The hub's run succeeds even when one of its searches failed.
    fake.runs.set("mail-hub", {
      status: "success",
      startedAt: "2026-12-28T14:29:13.000Z",
      output: {
        "Watches to check": [{ json: { sub_id: "works" } }, { json: { sub_id: "fails" } }],
        "Search Gmail": [
          { json: { content: [{ type: "text", text: "No messages found" }] } },
          { json: { error: "token expired" } },
        ],
      },
    });
    const service = open({ createApi: () => api });
    const problems = async () =>
      Object.fromEntries((await service.list()).items.map(({ id, problem }) => [id, problem]));
    expect(await problems()).toEqual({
      "flow:off": "Switched off in n8n",
      "flow:failed": "The last run in n8n failed",
      "flow:whatsapp": null,
      "mail:works": null,
      "mail:fails": "The last mail search failed",
    });
    expect((await byId(service))["flow:off"]!.nextAt).toBeNull();

    fake.workflows = fake.workflows.map((entry) =>
      entry.id === "bus-flow" ? { ...entry, active: false } : entry,
    );
    fake.runs.set("mail-hub", { status: "success", startedAt: "2026-12-28T13:00:00.000Z" });
    expect(await problems()).toMatchObject({
      "flow:whatsapp": "The event bus in n8n is switched off",
      "mail:works": "The Gmail watch hub in n8n has stopped running",
    });
  });

  test("sets, changes and cancels a time watch in n8n, and pushes its agent each time", async () => {
    const { fake, api } = createFakeN8n();
    const service = open({ createApi: () => api });
    const time = {
      cron: "0 9 * * *",
      timeZone: "Asia/Kolkata",
      nextAt: new Date("2026-12-29T03:30:00Z"),
    };
    const watch = await service.create({
      agentId: AGENT,
      prompt: "Check the visa",
      label: "visa",
      time,
      until: null,
      createdBy: "test",
    });
    expect(watch).toMatchObject({
      agentId: AGENT,
      label: "visa",
      instructions: "Check the visa",
      nextAt: "2026-12-29T03:30:00.000Z",
      frequency: "Every day at 09:00",
    });
    expect(service.forAgent(AGENT)?.items).toEqual([watch]);
    expect(service.forAgent(OTHER)).toBeNull();

    // A retry count from failed wake-ups does not carry over to a new time.
    Object.assign(fake.tables.time![0]!, { attempts: 4, last_error: "host asleep" });
    expect((await byId(service))[watch.id]!.problem).toContain("host asleep");
    const once = { cron: null, timeZone: "Asia/Kolkata", nextAt: new Date("2026-12-28T15:30:00Z") };
    const moved = await service.change({ watchId: watch.id, time: once });
    expect(moved).toMatchObject({
      label: "visa",
      nextAt: "2026-12-28T15:30:00.000Z",
      frequency: null,
      problem: null,
    });

    changed = [];
    expect(await service.cancel(watch.id)).toMatchObject({ id: watch.id });
    expect(fake.tables.time).toEqual([]);
    expect(service.forAgent(AGENT)).toBeNull();
    expect(changed).toEqual([AGENT]);
    expect(await service.cancel(watch.id)).toBeNull();
  });

  test("cancels a mail row or a workflow, never a hub", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.mail!.push(mailRow("one", "a"), mailRow("two", "b"));
    fake.workflows.push(
      workflow("poll", "poll", [cron("0 9 * * *"), code(`agentId: "${AGENT}"`), wake]),
    );
    const service = open({ createApi: () => api });
    await service.cancel("mail:one");
    await service.cancel("flow:poll");
    expect(Object.keys(await byId(service))).toEqual(["mail:two"]);
    expect(await service.cancel("flow:mail-hub")).toBeNull();
    expect(fake.workflows.map(({ id }) => id)).toContain("mail-hub");
  });

  test("keeps the last state with a note while n8n is down, also across a restart", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.mail!.push(mailRow("one", "a"));
    const service = open({ createApi: () => api });
    await service.list();
    fake.down = true;
    clock += 60_000;
    // One missed read is not worth a note.
    expect(await service.list()).toMatchObject({ staleSince: null });
    clock += 60_000;
    changed = [];
    expect(await service.list()).toMatchObject({
      items: [{ id: "mail:one" }],
      staleSince: "2026-12-28T14:30:00.000Z",
    });
    expect(changed).toEqual([AGENT]);
    await expect(service.cancel("mail:one")).rejects.toThrow("cannot be reached");

    const restarted = open({ createApi: () => api, onChange: () => {} });
    await restarted.start();
    expect(restarted.forAgent(AGENT)?.items).toMatchObject([{ id: "mail:one" }]);

    fake.down = false;
    fake.tables.mail = [];
    changed = [];
    expect(await service.list()).toEqual({ items: [], staleSince: null });
    expect(changed).toEqual([AGENT]);
  });

  test("another host asks the hub host instead of n8n", async () => {
    const { api } = createFakeN8n();
    const hub = open({ createApi: () => api });
    const calls: Array<Record<string, unknown>> = [];
    const peer = open({
      isThisHost: () => false,
      peerClient: (host) => (host === "prod" ? ({} as DaemonClient) : null),
      createApi: () => {
        throw new Error("only the hub host talks to n8n");
      },
      runOnHub: async (_client, args) => {
        calls.push(args);
        if (args.action === "list") {
          const { items, staleSince } = await hub.list();
          return { ok: true, watches: items, staleSince };
        }
        if (args.action === "create") {
          return {
            ok: true,
            watch: await hub.create({
              agentId: AGENT,
              prompt: String(args.prompt),
              label: String(args.label),
              time: { cron: null, timeZone: "Asia/Kolkata", nextAt: new Date(String(args.at)) },
              until: null,
              createdBy: "peer",
            }),
          };
        }
        return { ok: false, error: "n8n said no" };
      },
    });
    const watch = await peer.create({
      agentId: AGENT,
      prompt: "Call the bank",
      label: "bank",
      time: { cron: null, timeZone: "Asia/Kolkata", nextAt: new Date("2026-12-28T15:30:00Z") },
      until: null,
      createdBy: "agent:me",
    });
    expect(calls[0]).toMatchObject({
      action: "create",
      agentId: AGENT,
      at: "2026-12-28T15:30:00.000Z",
      createdBy: "agent:me",
    });
    expect(peer.forAgent(AGENT)?.items).toEqual([watch]);
    await expect(peer.cancel(watch.id)).rejects.toThrow("n8n said no");
  });
});
