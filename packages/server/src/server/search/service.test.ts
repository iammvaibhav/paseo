import { mkdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import { TestAgentStorage } from "../test-utils/agent-storage.js";
import { resolveMockSessionFile } from "../agent/providers/mock-load-test-agent.js";
import { createTranscriptSearchService, type TranscriptSearchService } from "./service.js";
import { tryLoadNodeSqlite } from "./sqlite.js";

let writes = 0;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const sqliteAvailable = (await tryLoadNodeSqlite()) !== null;

describe.skipIf(!sqliteAvailable)("TranscriptSearchService sweep", () => {
  let root: string;
  let storage: AgentStorage;
  let indexed: string[];
  let received: [agentId: string, texts: string[]][];
  let title: string;
  let service: TranscriptSearchService | null;

  function record(input: {
    id: string;
    provider: string;
    sessionId: string;
    nativeHandle?: string;
  }): StoredAgentRecord {
    const now = "2026-12-10T04:00:00.000Z";
    return {
      id: input.id,
      provider: input.provider,
      cwd: root,
      createdAt: now,
      updatedAt: now,
      labels: {},
      lastStatus: "closed",
      archivedAt: null,
      persistence: {
        provider: input.provider,
        sessionId: input.sessionId,
        ...(input.nativeHandle ? { nativeHandle: input.nativeHandle } : {}),
      },
    } as StoredAgentRecord;
  }

  async function writeMockTranscript(sessionId: string, text: string): Promise<string> {
    const file = resolveMockSessionFile(sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      `${JSON.stringify({ type: "timeline", item: { type: "assistant_message", text } })}\n`,
    );
    return file;
  }

  async function createService(agentStorage: AgentStorage): Promise<TranscriptSearchService> {
    service = await createTranscriptSearchService({
      paseoHome: root,
      agentStorage,
      logger: createTestLogger(),
      listener: {
        describe: async ({ id }) => {
          indexed.push(id);
          return { id, title };
        },
        receive: (source, chunks) => received.push([source.id, chunks.map((chunk) => chunk.text)]),
      },
    });
    if (!service) throw new Error("node:sqlite is available but the index did not open");
    return service;
  }

  beforeEach(async () => {
    root = await createTempDir("transcript-search-");
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude-config"));
    storage = new TestAgentStorage(path.join(root, "agents"), createTestLogger());
    indexed = [];
    received = [];
    title = "first title";
    service = null;
  });

  afterEach(async () => {
    await service?.stop();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await storage.flush();
    await removeTempDir(root);
  });

  test("a sweep reads a transcript only when its stamp changed, and never re-reads a missing one", async () => {
    const liveFile = await writeMockTranscript("live-session", "first draft of the webhook");
    await storage.upsert(
      record({ id: "live", provider: "mock", sessionId: "live-session", nativeHandle: liveFile }),
    );
    await storage.upsert(record({ id: "gone", provider: "claude", sessionId: "gone-session" }));
    const search = await createService(storage);

    await search.reconcile();
    expect(indexed.toSorted()).toEqual(["gone", "live"]);
    expect(search.search("webhook").map((hit) => hit.agentId)).toEqual(["live"]);

    indexed = [];
    await search.reconcile();
    await search.reconcile();
    expect(indexed).toEqual([]);

    await writeMockTranscript("live-session", "second draft about invoices");
    const later = new Date("2026-12-10T05:00:00.000Z");
    await utimes(liveFile, later, later);
    await search.reconcile();
    expect(indexed).toEqual(["live"]);
    expect(search.search("invoices").map((hit) => hit.agentId)).toEqual(["live"]);
  });

  async function writeConversation(sessionId: string, texts: string[]): Promise<string> {
    const file = resolveMockSessionFile(sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    const lines = texts.map((text, index) => {
      const type = index % 2 === 0 ? "user_message" : "assistant_message";
      return JSON.stringify({ type: "timeline", item: { type, text } });
    });
    await writeFile(file, `${lines.join("\n")}\n`);
    // Every rewrite needs a stamp of its own.
    writes += 1;
    const stamp = new Date(Date.parse("2026-12-10T05:00:00.000Z") + writes * 1000);
    await utimes(file, stamp, stamp);
    return file;
  }

  test("the listener gets only the turns that changed, and all of them again under a new title", async () => {
    const file = await writeConversation("chat", ["ask one", "reply one", "ask two"]);
    await storage.upsert(
      record({ id: "chat", provider: "mock", sessionId: "chat", nativeHandle: file }),
    );
    const search = await createService(storage);
    await search.reconcile();
    expect(received).toEqual([["chat", ["ask one", "reply one", "ask two"]]]);

    received = [];
    await writeConversation("chat", ["ask one", "reply one", "ask two", "reply two"]);
    await search.reconcile();
    expect(received).toEqual([["chat", ["ask two", "reply two"]]]);

    received = [];
    title = "second title";
    await writeConversation("chat", ["ask one", "reply one", "ask two", "reply two", "ask three"]);
    await search.reconcile();
    const everything = ["ask one", "reply one", "ask two", "reply two", "ask three"];
    expect(received).toEqual([["chat", everything]]);

    received = [];
    expect(await search.handOverAll()).toBe(1);
    expect(received).toEqual([["chat", everything]]);
  });

  test("an agent that is gone leaves the index", async () => {
    const file = await writeConversation("chat", ["about giraffes"]);
    const stored = record({ id: "chat", provider: "mock", sessionId: "chat", nativeHandle: file });
    await storage.upsert(stored);
    const search = await createService(storage);
    await search.reconcile();
    expect(search.search("giraffes")).toHaveLength(1);

    await storage.remove("chat");
    await search.reconcile();
    expect(search.search("giraffes")).toEqual([]);
  });

  test("the next timed sweep starts an interval after the previous one ends, never alongside it", async () => {
    let listCalls = 0;
    const listGate = Promise.withResolvers<void>();
    class SlowListingStorage extends TestAgentStorage {
      override async readFleetInventory(): Promise<StoredAgentRecord[]> {
        listCalls += 1;
        if (listCalls === 1) await listGate.promise;
        return super.readFleetInventory();
      }
    }
    const slowStorage = new SlowListingStorage(path.join(root, "agents"), createTestLogger());
    await slowStorage.initialize();
    const search = await createService(slowStorage);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    // A laptop that slept through four intervals wakes with the first sweep still frozen.
    search.start();
    await vi.advanceTimersByTimeAsync(4 * SWEEP_INTERVAL_MS);
    expect(listCalls).toBe(1);

    listGate.resolve();
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS - 1);
    expect(listCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(listCalls).toBe(2);
  });
});
