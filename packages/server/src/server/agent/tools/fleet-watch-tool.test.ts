import { beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentWatch } from "@getpaseo/protocol/agent-watches";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type {
  AgentWatchService,
  ChangeWatchInput,
  CreateWatchInput,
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
  let created: CreateWatchInput[];
  let changed: ChangeWatchInput[];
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
        items: [watch("a", ME), watch("b", OTHER)],
        staleSince: null,
      }),
      create: async (input) => {
        created.push(input);
        return { watch: watch("new", input.agentId), trial: null };
      },
      change: async (input) => {
        changed.push(input);
        return { watch: watch(input.watchId, ME), trial: null };
      },
      cancel: async (id) => (id === "a" ? watch(id, ME) : null),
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
        readFleetInventory: async () => [],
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
    expect(answer).toMatchObject({ ok: true, watch: { id: "new", agentId: ME } });
    expect(created).toEqual([
      {
        agentId: ME,
        prompt: "Water the plants.\nBoth rooms.",
        label: "Water the plants.",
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

  test("one call waits for an answer on WhatsApp, with a deadline", async () => {
    const check = 'return {"wake": event["chat"] == "919876543210@c.us"}';
    await call(
      {
        action: "create",
        source: "whatsapp",
        prompt: "Tell Vaibhav what they wrote.",
        check,
        deadline: "2027-01-01T18:00",
        deadlinePrompt: "Ask Vaibhav whether to remind them.",
      },
      ME,
    );
    expect(created).toMatchObject([
      {
        source: "whatsapp",
        account: "",
        time: null,
        check,
        once: true,
        deadline: new Date("2027-01-01T12:30:00Z"),
        deadlinePrompt: "Ask Vaibhav whether to remind them.",
      },
    ]);
  });

  test("a schedule with a check ends with the first wake-up unless told otherwise", async () => {
    const base = { action: "create", prompt: "x", repeat: "every 10 minutes", check: "return {}" };
    await call(base, ME);
    await call({ ...base, once: false }, ME);
    expect(created.map(({ once }) => once)).toEqual([true, false]);
  });

  test("refuses what does not go together", async () => {
    const error = async (args: Record<string, unknown>) =>
      (await call({ action: "create", prompt: "x", ...args }, ME)).error;
    expect(await error({ source: "slack", at: "18:00" })).toContain("only go with source cron");
    expect(await error({ source: "gmail" })).toContain("account");
    expect(await error({ source: "slack", account: "work" })).toContain("account");
    expect(await error({ source: "slack", deadline: "18:00" })).toContain("go together");
    expect(await error({ source: "cron" })).toContain("exactly one of");
    expect(await call({ action: "change", watchId: "a", source: "slack" }, ME)).toMatchObject({
      error: expect.stringContaining("cannot be changed"),
    });
    expect([created, changed]).toEqual([[], []]);
  });

  test('change sends only what was given; "" takes something away', async () => {
    await call(
      { action: "change", watchId: "a", label: "new words", until: "", check: "", deadline: "" },
      ME,
    );
    expect(changed).toEqual([
      { watchId: "a", label: "new words", until: null, check: null, deadline: null },
    ]);
  });

  test("list is about one agent unless all is asked for", async () => {
    const ids = async (args: Record<string, unknown>) =>
      ((await call({ action: "list", ...args }, ME)).watches as AgentWatch[]).map(({ id }) => id);
    expect(await ids({})).toEqual(["a"]);
    expect(await ids({ all: true })).toEqual(["a", "b"]);
  });

  test("says what is wrong instead of failing silently", async () => {
    expect(await call({ action: "cancel", watchId: "gone" }, ME)).toEqual({
      ok: false,
      error: 'There is no watch "gone"',
    });
    expect(
      await call({ action: "create", prompt: "x", at: "18:00", until: "2027-01-31" }, ME),
    ).toMatchObject({ ok: false, error: "until does not go with at or inMinutes: they run once" });
    watches.create = async () => {
      throw new Error("n8n answered 401 to POST /data-tables");
    };
    expect(await call({ action: "create", prompt: "x", inMinutes: 5 }, ME)).toMatchObject({
      ok: false,
      error: "n8n answered 401 to POST /data-tables",
    });
  });
});
