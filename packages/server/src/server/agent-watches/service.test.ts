import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentWatch, AgentWatchesConfig } from "@getpaseo/protocol/agent-watches";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { N8nApi, N8nNode, N8nRow, N8nRun, N8nWorkflow, WatchTrial } from "./n8n-api.js";
import {
  createAgentWatchService,
  type AgentWatchService,
  type CreateWatchInput,
} from "./service.js";

const AGENT = "5f3c0f4e-9b2a-4d6c-8e7a-1b2c3d4e5f6a";
const OTHER = "7a8b9c0d-1e2f-3a4b-5c6d-7e8f9a0b1c2d";
const NOW = Date.parse("2026-12-28T14:30:00Z");

const config: AgentWatchesConfig = {
  hubHost: "prod",
  n8nUrl: "http://127.0.0.1:5678",
  n8nWebUrl: "https://n8n.example",
  apiKey: "aside://me@x/key",
  tableId: "watches",
  workflowId: "hub",
  mailWorkflowId: "mail-hub",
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
const watchRow = (id: string, values: Partial<N8nRow> = {}): N8nRow => ({
  id: 1,
  createdAt: "2026-12-04T07:15:51.315Z",
  watch_id: id,
  source: "cron",
  schedule: "0 9 * * *",
  time_zone: "Asia/Kolkata",
  next_run: "2026-12-29T03:30:00.000Z",
  account: "",
  check: "",
  state: "",
  agent_id: AGENT,
  prompt: "Read it",
  once: false,
  deadline: "",
  deadline_prompt: "",
  label: id,
  ends_at: "",
  last_run: "",
  failures: 0,
  failed_at: "",
  last_error: "",
  lock: "",
  ...values,
});
const event = { schedule: "", next_run: "" };

/** An n8n with tables, workflows and runs that tests edit directly. */
function createFakeN8n() {
  const ok = (startedAt = "2026-12-28T14:29:13.000Z"): N8nRun => ({ status: "success", startedAt });
  const fake = {
    down: false,
    workflows: [
      workflow("hub", "Agent watches", [node("scheduleTrigger"), wake]),
      workflow("mail-hub", "Agent watches: new mail", [node("scheduleTrigger"), wake]),
      workflow("bus-flow", "Agent event bus", [node("webhook")]),
    ],
    tables: { watches: [], bus: [] } as Record<string, N8nRow[]>,
    trials: [] as unknown[],
    trial: { ok: true, runs: [{ wake: false, details: "" }] } as WatchTrial,
    runs: new Map<string, N8nRun>([
      ["hub", ok()],
      ["mail-hub", ok()],
    ]),
  };
  const matches = (row: N8nRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const guard = () => {
    if (fake.down) throw new Error("connect ECONNREFUSED");
  };
  const api: N8nApi = {
    tryCheck: async (trial) => {
      fake.trials.push(trial);
      return fake.trial;
    },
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

  test("reads rows and workflows of every shape as watches of their agents", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.watches!.push(
      watchRow("reminder"),
      watchRow("one-off", {
        schedule: "2026-12-30T03:30:00.000Z",
        next_run: "2026-12-30T03:30:00.000Z",
      }),
      watchRow("page", { schedule: "*/10 * * * *", check: "return {}", once: true }),
      watchRow("claim", {
        ...event,
        source: "gmail",
        account: "work",
        check: "return {}",
        last_run: "2026-12-28T14:29:13.000Z",
        ends_at: "2027-02-27T18:30:00.000Z",
      }),
      watchRow("shop", {
        ...event,
        source: "whatsapp",
        once: true,
        deadline: "2026-12-29T12:30:00.000Z",
        deadline_prompt: "Ask whether to call",
      }),
    );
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

    // Soonest first, by the next run or the deadline; the others at the end.
    expect(Object.keys(watches)).toEqual([
      "flow:price",
      "reminder",
      "page",
      "flow:daily",
      "shop",
      "one-off",
      "flow:whatsapp",
      "claim",
    ]);
    expect(watches.reminder).toMatchObject({
      kind: "time",
      source: "cron",
      frequency: "Every day at 09:00",
      nextAt: "2026-12-29T03:30:00.000Z",
      once: false,
      problem: null,
    });
    expect(watches["one-off"]).toMatchObject({ kind: "time", frequency: null });
    expect(watches.page).toMatchObject({
      kind: "poll",
      frequency: "Every 10 minutes",
      check: "return {}",
      once: true,
    });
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
    expect(watches.claim).toMatchObject({
      kind: "mail",
      source: "gmail",
      nextAt: null,
      createdAt: "2026-12-04T07:15:51.315Z",
      lastRunAt: "2026-12-28T14:29:13.000Z",
      endsAt: "2027-02-27T18:30:00.000Z",
      problem: null,
    });
    expect(watches.shop).toMatchObject({
      kind: "event",
      nextAt: null,
      deadlineAt: "2026-12-29T12:30:00.000Z",
      deadlinePrompt: "Ask whether to call",
    });
  });

  test("a dead watch says why; a few failures only show as the last error", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.watches!.push(
      watchRow("time"),
      watchRow("nine", { failures: 9, last_error: "host asleep" }),
      watchRow("ten", { failures: 10, last_error: "host asleep" }),
      watchRow("mail", { ...event, source: "gmail", account: "work" }),
      watchRow("chat", { ...event, source: "slack" }),
    );
    fake.tables.bus!.push({ id: 1, createdAt: "", workflow_id: "whatsapp" });
    const target = code(`const AGENT_ID = '${AGENT}';`);
    fake.workflows.push(
      workflow("off", "off", [cron("0 9 * * *"), target, wake], false),
      workflow("failed", "failed", [cron("0 9 * * *"), target, wake]),
      workflow("whatsapp", "whatsapp", [node("webhook"), target, wake]),
    );
    fake.runs.set("failed", { status: "error", startedAt: "2026-12-28T03:30:00.000Z" });
    const service = open({ createApi: () => api });
    const problems = async () =>
      Object.fromEntries((await service.list()).items.map(({ id, problem }) => [id, problem]));
    const healthy = {
      "flow:off": "Switched off in n8n",
      "flow:failed": "The last run in n8n failed",
      "flow:whatsapp": null,
      time: null,
      nine: null,
      ten: "Failed 10 times in a row, still trying: host asleep",
      mail: null,
      chat: null,
    };
    expect(await problems()).toEqual(healthy);
    expect((await byId(service)).nine!.lastError).toBe("host asleep");
    expect((await byId(service))["flow:off"]!.nextAt).toBeNull();

    fake.workflows = fake.workflows.map((entry) =>
      entry.id === "bus-flow" ? { ...entry, active: false } : entry,
    );
    fake.runs.set("mail-hub", { status: "error", startedAt: "2026-12-28T14:29:00.000Z" });
    expect(await problems()).toEqual({
      ...healthy,
      "flow:whatsapp": "The event bus in n8n is switched off",
      chat: "The event bus in n8n is switched off",
      mail: "The workflow for new mail in n8n failed on its last run",
    });
    fake.runs.set("hub", { status: "success", startedAt: "2026-12-28T13:00:00.000Z" });
    expect(await problems()).toMatchObject({
      time: "The workflow for watches in n8n has stopped running",
      ten: healthy.ten,
    });
  });

  const reminder: CreateWatchInput = {
    agentId: AGENT,
    prompt: "Check the visa",
    label: "visa",
    source: "cron",
    account: "",
    time: {
      cron: "0 9 * * *",
      timeZone: "Asia/Kolkata",
      nextAt: new Date("2026-12-29T03:30:00Z"),
    },
    timeZone: "Asia/Kolkata",
    check: null,
    once: false,
    deadline: null,
    deadlinePrompt: "",
    until: null,
    createdBy: "test",
  };

  test("sets, changes and cancels a watch in n8n, and pushes its agent each time", async () => {
    const { fake, api } = createFakeN8n();
    const service = open({ createApi: () => api });
    const { watch, trial } = await service.create(reminder);
    expect(trial).toBeNull();
    expect(watch).toMatchObject({
      agentId: AGENT,
      label: "visa",
      instructions: "Check the visa",
      nextAt: "2026-12-29T03:30:00.000Z",
      frequency: "Every day at 09:00",
    });
    expect(service.forAgent(AGENT)?.items).toEqual([watch]);
    expect(service.forAgent(OTHER)).toBeNull();

    // A changed watch starts afresh: tried again now, whatever failed before.
    Object.assign(fake.tables.watches![0]!, { failures: 14, last_error: "host asleep" });
    expect((await byId(service))[watch.id]!.problem).toContain("host asleep");
    const once = { cron: null, timeZone: "Asia/Kolkata", nextAt: new Date("2026-12-28T15:30:00Z") };
    const moved = await service.change({ watchId: watch.id, time: once });
    expect(moved.watch).toMatchObject({
      label: "visa",
      nextAt: "2026-12-28T15:30:00.000Z",
      frequency: null,
      problem: null,
      lastError: null,
    });
    expect(fake.tables.watches![0]!.schedule).toBe("2026-12-28T15:30:00.000Z");

    changed = [];
    expect(await service.cancel(watch.id)).toMatchObject({ id: watch.id });
    expect(fake.tables.watches).toEqual([]);
    expect(service.forAgent(AGENT)).toBeNull();
    expect(changed).toEqual([AGENT]);
    expect(await service.cancel(watch.id)).toBeNull();
  });

  test("a check is tried before anything is saved, and refused when it fails", async () => {
    const { fake, api } = createFakeN8n();
    const service = open({ createApi: () => api });
    const mail: CreateWatchInput = {
      ...reminder,
      source: "gmail",
      account: "work",
      time: null,
      check: "return state['x']",
      deadline: new Date("2027-01-01T12:30:00Z"),
      deadlinePrompt: "Ask again",
    };
    fake.trial = { ok: false, error: 'key "x" not in dict (on 1a2b)', runs: [] };
    await expect(service.create(mail)).rejects.toThrow('key "x" not in dict (on 1a2b)');
    expect(fake.tables.watches).toEqual([]);

    fake.trial = { ok: true, runs: [{ event: { id: "1a2b" }, wake: true, details: "yes" }] };
    const { watch, trial } = await service.create(mail);
    expect(trial).toEqual(fake.trial);
    expect(fake.trials.at(-1)).toEqual({
      source: "gmail",
      account: "work",
      check: "return state['x']",
      timeZone: "Asia/Kolkata",
    });
    expect(watch).toMatchObject({ kind: "mail", deadlineAt: "2027-01-01T12:30:00.000Z" });

    // Another script may keep another state; other changes leave state and check alone.
    fake.tables.watches![0]!.state = "7";
    await service.change({ watchId: watch.id, label: "claim", deadline: null });
    expect(fake.tables.watches![0]).toMatchObject({ label: "claim", deadline: "", state: "7" });
    expect(fake.trials).toHaveLength(2);
    await service.change({ watchId: watch.id, check: "return {'wake': True}" });
    expect(fake.tables.watches![0]!.state).toBe("");
    expect(fake.trials).toHaveLength(3);
    await service.change({ watchId: watch.id, check: null });
    expect(fake.tables.watches![0]!.check).toBe("");
    await expect(service.change({ watchId: watch.id, time: reminder.time! })).rejects.toThrow(
      "has no schedule",
    );
  });

  test("cancels a row or a workflow of its own, never a shared one", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.watches!.push(watchRow("one"), watchRow("two"));
    fake.workflows.push(
      workflow("poll", "poll", [cron("0 9 * * *"), code(`agentId: "${AGENT}"`), wake]),
    );
    const service = open({ createApi: () => api });
    await service.cancel("one");
    await expect(service.change({ watchId: "flow:poll", label: "x" })).rejects.toThrow(
      "change it in n8n",
    );
    await service.cancel("flow:poll");
    expect(Object.keys(await byId(service))).toEqual(["two"]);
    expect(await service.cancel("flow:mail-hub")).toBeNull();
    expect(fake.workflows.map(({ id }) => id)).toContain("mail-hub");
  });

  test("keeps the last state with a note while n8n is down, also across a restart", async () => {
    const { fake, api } = createFakeN8n();
    fake.tables.watches!.push(watchRow("one"));
    const service = open({ createApi: () => api });
    await service.list();
    fake.down = true;
    clock += 60_000;
    // One missed read is not worth a note.
    expect(await service.list()).toMatchObject({ staleSince: null });
    clock += 60_000;
    changed = [];
    expect(await service.list()).toMatchObject({
      items: [{ id: "one" }],
      staleSince: "2026-12-28T14:30:00.000Z",
    });
    expect(changed).toEqual([AGENT]);
    await expect(service.cancel("one")).rejects.toThrow("cannot be reached");

    const restarted = open({ createApi: () => api, onChange: () => {} });
    await restarted.start();
    expect(restarted.forAgent(AGENT)?.items).toMatchObject([{ id: "one" }]);

    fake.down = false;
    fake.tables.watches = [];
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
            ...(await hub.create({
              ...reminder,
              source: "whatsapp",
              time: null,
              check: String(args.check),
              deadline: new Date(String(args.deadline)),
              deadlinePrompt: String(args.deadlinePrompt),
            })),
          };
        }
        return { ok: false, error: "n8n said no" };
      },
    });
    const { watch, trial } = await peer.create({
      ...reminder,
      source: "whatsapp",
      time: null,
      check: "return {'wake': True}",
      once: true,
      deadline: new Date("2027-01-01T12:30:00Z"),
      deadlinePrompt: "Ask again",
      createdBy: "agent:me",
    });
    expect(calls[0]).toEqual({
      action: "create",
      agentId: AGENT,
      prompt: "Check the visa",
      label: "visa",
      source: "whatsapp",
      timeZone: "Asia/Kolkata",
      check: "return {'wake': True}",
      once: true,
      deadline: "2027-01-01T12:30:00.000Z",
      deadlinePrompt: "Ask again",
      createdBy: "agent:me",
    });
    expect(trial?.ok).toBe(true);
    expect(peer.forAgent(AGENT)?.items).toEqual([watch]);
    await expect(
      peer.change({ watchId: watch.id, time: reminder.time!, check: null, deadline: null }),
    ).rejects.toThrow("n8n said no");
    expect(calls.at(-1)).toEqual({
      action: "change",
      watchId: watch.id,
      repeat: "0 9 * * *",
      timeZone: "Asia/Kolkata",
      check: "",
      deadline: "",
    });
    await expect(peer.cancel(watch.id)).rejects.toThrow("n8n said no");
  });
});
