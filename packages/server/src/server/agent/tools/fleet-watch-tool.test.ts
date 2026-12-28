import { beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentWatch } from "@getpaseo/protocol/agent-watches";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type {
  AgentWatchService,
  ChangeTimeWatchInput,
  CreateTimeWatchInput,
} from "../../agent-watches/service.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { createPaseoToolCatalog } from "./paseo-tools.js";

const ME = "5f3c0f4e-9b2a-4d6c-8e7a-1b2c3d4e5f6a";
const OTHER = "7a8b9c0d-1e2f-3a4b-5c6d-7e8f9a0b1c2d";

const watch = (id: string, agentId: string): AgentWatch => ({
  id,
  agentId,
  kind: "time",
  label: id,
  instructions: null,
  createdAt: null,
  nextAt: null,
  frequency: null,
  timeZone: null,
  lastRunAt: null,
  endsAt: null,
  problem: null,
  url: null,
});

describe("fleet_watch", () => {
  let created: CreateTimeWatchInput[];
  let changed: ChangeTimeWatchInput[];
  let watches: AgentWatchService;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-28T14:30:00Z"), toFake: ["Date"] });
    created = [];
    changed = [];
    watches = {
      start: async () => {},
      stop: () => {},
      forAgent: () => null,
      list: async () => ({
        items: [watch("time:a", ME), watch("mail:b", OTHER)],
        staleSince: null,
      }),
      create: async (input) => {
        created.push(input);
        return watch("time:new", input.agentId);
      },
      change: async (input) => {
        changed.push(input);
        return watch(input.watchId, ME);
      },
      cancel: async (id) => (id === "time:a" ? watch(id, ME) : null),
    };
    return () => vi.useRealTimers();
  });

  const call = async (args: Record<string, unknown>, callerAgentId?: string) => {
    const catalog = createPaseoToolCatalog({
      agentManager: {
        getAgent: (id: string) =>
          id === ME ? { id, cwd: "/work", lifecycle: "idle" as const } : null,
        listAgents: () => [{ id: ME, name: "worker" }],
        getPluginTools: () => [],
      } as unknown as AgentManager,
      agentStorage: {
        get: async (id: string) => (id === ME ? { id, title: "Worker" } : null),
        listAll: async () => [],
      } as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      agentWatches: watches,
      ...(callerAgentId ? { callerAgentId } : {}),
      logger: createTestLogger(),
    });
    const { structuredContent } = await catalog.executeTool("fleet_watch", args, {
      callerClient: callerAgentId ? undefined : "toolhive",
    });
    return structuredContent as Record<string, unknown>;
  };

  test("wakes the calling agent by default and names the reminder after its prompt", async () => {
    const answer = await call(
      { action: "create", prompt: "Water the plants.\nBoth rooms.", repeat: "daily 09:00" },
      ME,
    );
    expect(answer).toMatchObject({ ok: true, watch: { id: "time:new", agentId: ME } });
    expect(created).toEqual([
      {
        agentId: ME,
        prompt: "Water the plants.\nBoth rooms.",
        label: "Water the plants.",
        time: {
          cron: "0 9 * * *",
          timeZone: "Asia/Kolkata",
          nextAt: new Date("2026-12-29T03:30:00Z"),
        },
        until: null,
        createdBy: `agent:${ME}`,
      },
    ]);
  });

  test("a caller the daemon cannot identify has to name an agent that exists", async () => {
    const base = { action: "create", prompt: "x", inMinutes: 5 };
    expect(await call(base)).toMatchObject({
      ok: false,
      error: expect.stringContaining("$PASEO_AGENT_ID"),
    });
    expect(await call({ ...base, agentId: OTHER })).toMatchObject({
      ok: false,
      error: expect.stringContaining("not found"),
    });
    expect(await call({ ...base, agentId: ME })).toMatchObject({ ok: true });
    expect(created).toMatchObject([{ agentId: ME, createdBy: "toolhive" }]);
  });

  test("change sends only what was given; an empty until removes the end", async () => {
    await call({ action: "change", watchId: "time:a", label: "new words", until: "" }, ME);
    expect(changed).toEqual([{ watchId: "time:a", label: "new words", until: null }]);
  });

  test("list is about one agent unless all is asked for", async () => {
    const ids = async (args: Record<string, unknown>) =>
      ((await call({ action: "list", ...args }, ME)).watches as AgentWatch[]).map(({ id }) => id);
    expect(await ids({})).toEqual(["time:a"]);
    expect(await ids({ all: true })).toEqual(["time:a", "mail:b"]);
  });

  test("says what is wrong instead of failing silently", async () => {
    expect(await call({ action: "cancel", watchId: "time:gone" }, ME)).toEqual({
      ok: false,
      error: 'There is no watch "time:gone"',
    });
    expect(
      await call({ action: "create", prompt: "x", at: "18:00", until: "2027-01-31" }, ME),
    ).toMatchObject({ ok: false, error: "until only goes with repeat" });
    watches.create = async () => {
      throw new Error("n8n answered 401 to POST /data-tables");
    };
    expect(await call({ action: "create", prompt: "x", inMinutes: 5 }, ME)).toMatchObject({
      ok: false,
      error: "n8n answered 401 to POST /data-tables",
    });
  });
});
