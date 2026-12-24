import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { ThreadFork } from "../agent/fork-agent.js";
import { ThreadForks } from "./forks.js";
import type { DocThreadRecord } from "./store.js";

const { openThreadFork } = vi.hoisted(() => ({
  openThreadFork: vi.fn<() => Promise<ThreadFork>>(),
}));
vi.mock("../agent/fork-agent.js", () => ({ openThreadFork }));

let directory: string;
beforeEach(() => {
  directory = createTempDirSync("paseo-thread-forks-");
});
afterEach(() => removeTempDirSync(directory));

function setup() {
  const live = new Set<string>();
  const sessions = new Map<string, string | null>();
  const file = path.join(directory, "fork.jsonl");
  const agentManager = {
    getAgent: (id: string) => (live.has(id) ? { id } : null),
    hasInFlightRun: () => false,
    archiveAgent: async (id: string) => void live.delete(id),
    async *streamAgent() {
      yield { type: "timeline", item: { type: "assistant_message", text: "Because." } };
    },
  };
  const forks = new ThreadForks({
    agentManager: agentManager as never,
    agentStorage: {} as never,
    logger: createTestLogger(),
    loadSession: (id) => sessions.get(id) ?? null,
    saveSession: (id, session) => void sessions.set(id, session),
  });
  const opened: ThreadFork = {
    agentId: "fork-1",
    session: { provider: "omp", sessionId: "s", nativeHandle: file },
    attachments: [],
  };
  const start = () => {
    writeFileSync(file, "{}");
    live.add("fork-1");
    return opened;
  };
  const ask = () =>
    forks.ask({
      thread: { id: "t", agentId: "a" } as DocThreadRecord,
      introduction: "",
      question: "Why?",
    });
  return { forks, live, sessions, file, start, ask };
}

test("deletes the session of a fork that was still starting when its thread closed", async () => {
  const { forks, live, sessions, file, start, ask } = setup();
  let ready = (_fork: ThreadFork) => {};
  openThreadFork.mockReturnValueOnce(new Promise((resolve) => (ready = resolve)));
  const answer = ask();
  const removed = forks.remove("t");
  await new Promise((resolve) => setImmediate(resolve));
  ready(start());
  await Promise.all([answer, removed]);
  expect(existsSync(file)).toBe(false);
  expect(sessions.get("t")).toBeNull();
  expect(live.size).toBe(0);
});

test("forks the agent anew for a question after the removal", async () => {
  const { forks, start, ask } = setup();
  openThreadFork.mockImplementation(async () => start());
  await ask();
  const removed = forks.remove("t");
  const next = ask();
  await Promise.all([removed, next]);
  expect(openThreadFork).toHaveBeenLastCalledWith(expect.objectContaining({ session: null }));
});
