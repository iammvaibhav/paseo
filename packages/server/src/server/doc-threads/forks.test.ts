import { beforeEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentManagerEvent } from "../agent/agent-manager.js";
import type { AgentStreamEvent, AgentTimelineItem } from "../agent/agent-sdk-types.js";
import type { ThreadFork } from "../agent/fork-agent.js";
import { ThreadForks } from "./forks.js";
import type { DocThreadRecord } from "./store.js";

const { openThreadFork } = vi.hoisted(() => ({
  openThreadFork: vi.fn<() => Promise<ThreadFork>>(),
}));
vi.mock("../agent/fork-agent.js", () => ({ openThreadFork }));

beforeEach(() => {
  openThreadFork.mockReset();
  openThreadFork.mockResolvedValue({ agentId: "fork-1", attachments: [] });
});

function setup(saved: { agentId: string | null; session: string | null }) {
  const records = new Map<string, { archivedAt: string | null }>();
  if (saved.agentId) records.set(saved.agentId, { archivedAt: null });
  const log: string[] = [];
  const sent: Array<{ agentId: string; prompt: unknown }> = [];
  let publish = (_event: AgentManagerEvent) => {};
  let finish = () => {};
  const forks = new ThreadForks({
    paseoHome: "/nowhere",
    agentManager: {
      subscribe: (listener: typeof publish) => (publish = listener),
      hasInFlightRun: () => false,
      getAgent: () => null,
      getLastAssistantMessage: async () => "- Keep it",
      archiveAgentForClient: async (id: string) => void log.push(`archive ${id}`),
    } as never,
    agentStorage: { get: async (id: string) => records.get(id) ?? null } as never,
    logger: createTestLogger(),
    sender: {
      async send(input) {
        sent.push(input);
        return "turn_started";
      },
      settled: () => new Promise((resolve) => (finish = () => resolve({ failed: false }))),
    },
    registry: {
      all: () => (saved.agentId ? [{ threadId: "t", agentId: saved.agentId }] : []),
      get: () => saved,
      set: (_threadId, agentId) => {
        saved = { agentId, session: null };
        records.set(agentId, { archivedAt: null });
      },
    },
    events: {
      working: () => log.push("working"),
      writing: () => {},
      answered: (_threadId, text) => log.push(text),
      ended: (_threadId, error) => log.push(`ended ${error}`),
      waiting: () => log.push("waiting"),
    },
  });
  const emit = (event: Partial<AgentStreamEvent>) =>
    publish({
      type: "agent_stream",
      agentId: "fork-1",
      event: { provider: "omp", ...event } as AgentStreamEvent,
    });
  const say = (text: string, messageId: string) =>
    emit({ type: "timeline", item: { type: "assistant_message", text, messageId } });
  const show = (type: "user_message" | "tool_call") =>
    emit({ type: "timeline", item: { type, text: "" } as unknown as AgentTimelineItem });
  const message = (question: string) => ({
    thread: { id: "t", agentId: "a" } as DocThreadRecord,
    introduction: "A copy.",
    question,
  });
  return { forks, log, sent, emit, say, show, message, finish: () => finish() };
}

test("tells a new fork where it is, and an existing one only the question", async () => {
  const { forks, sent, message } = setup({ agentId: null, session: null });
  await Promise.all([forks.send(message("Why?")), forks.send(message("And now?"))]);
  expect(openThreadFork).toHaveBeenCalledOnce();
  expect(sent).toEqual([
    { agentId: "fork-1", prompt: "A copy.\n\nWhy?" },
    { agentId: "fork-1", prompt: "And now?" },
  ]);
});

test("frees a fork from before of its old limit, with its history", async () => {
  const session = { provider: "omp", sessionId: "s", nativeHandle: "/f.jsonl" };
  const { forks, sent, message } = setup({ agentId: null, session: JSON.stringify(session) });
  await forks.send(message("Do it"));
  expect(openThreadFork).toHaveBeenCalledWith(expect.objectContaining({ session }));
  expect(sent[0]!.prompt).toMatch(/^The limit this thread started with.* is gone\.\n\nDo it$/);
});

test("answers with each message that no tool call follows, also in a turn it started itself", () => {
  const { log, emit, say, show } = setup({ agentId: "fork-1", session: null });
  emit({ type: "turn_started" });
  show("user_message");
  say("Let me look.", "1");
  show("tool_call");
  say("It is ", "2");
  // A question that comes in the middle of a sentence does not cut it.
  show("user_message");
  say("blue.", "2");
  say("And round.", "3");
  emit({ type: "turn_completed" });
  emit({ type: "turn_started" });
  say("The job is done.", "4");
  emit({ type: "turn_completed" });
  expect(log).toEqual([
    "working",
    "It is blue.",
    "And round.",
    "ended null",
    "working",
    "The job is done.",
    "ended null",
  ]);
});

test("keeps the summary out of the thread", async () => {
  const { forks, log, sent, emit, say, message, finish } = setup({
    agentId: "fork-1",
    session: null,
  });
  const summary = forks.ask(message("Summarize"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  emit({ type: "turn_started" });
  say("- Keep it", "1");
  finish();
  expect(await summary).toBe("- Keep it");
  emit({ type: "turn_completed" });
  expect(log).toEqual([]);
});

test("archives the fork with its thread, and one that was still starting", async () => {
  let ready = (_fork: ThreadFork) => {};
  openThreadFork.mockReturnValueOnce(new Promise((resolve) => (ready = resolve)));
  const { forks, log, emit, message } = setup({ agentId: null, session: null });
  const sending = forks.send(message("Why?"));
  const removed = forks.remove("t");
  await vi.waitFor(() => expect(openThreadFork).toHaveBeenCalled());
  ready({ agentId: "fork-1", attachments: [] });
  await Promise.all([sending, removed]);
  emit({ type: "turn_canceled", reason: "Archived" });
  expect(log).toEqual(["archive fork-1"]);
});
