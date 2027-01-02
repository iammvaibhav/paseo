import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createAgentMessageDeliveryStub } from "../test-utils/session-stubs.js";
import { AgentManager, type ManagedAgent } from "./agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { forkAgentToSibling, openThreadFork, type ForkAgentBoundary } from "./fork-agent.js";
import { wrapSessionProvider } from "./provider-registry.js";
import { createTestEnsureAgentInitialized } from "./test-utils/agent-loading.js";
import type { QueuedProviderSwitch } from "../messages.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentTimelineItem,
} from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

/** A source session as the manager actually holds it: behind `wrapSessionProvider`. */
function createWrappedSourceSession(): AgentSession {
  const inner = {
    provider: "omp",
    id: "session-1",
    capabilities: {
      supportsStreaming: true,
      supportsPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
    },
    run: vi.fn(),
    startTurn: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    streamHistory: async function* () {},
    getRuntimeInfo: vi.fn(),
    getAvailableModes: async () => [],
    getCurrentMode: async () => null,
    setMode: async () => {},
    getPendingPermissions: () => [],
    respondToPermission: async () => {},
    describePersistence: () => null,
    interrupt: async () => {},
    close: async () => {},
  } as unknown as AgentSession;
  return wrapSessionProvider("omp", inner);
}

function timelineRow(seq: number, item: AgentTimelineItem): AgentTimelineRow {
  return { seq, timestamp: `2026-07-30T10:20:3${seq}.400Z`, item };
}

/** An OMP session JSONL on disk with the scenario's default chat (too large to read as a stub). */
function createSessionFile(fileName: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "fork-agent-omp-"));
  const file = path.join(dir, fileName);
  const sessionLine = JSON.stringify({
    type: "session",
    id: "omp-session-1",
    cwd: "/tmp/project",
    timestamp: "2026-08-12T00:00:00.000Z",
  });
  const chat = [
    message("user-1", null, { role: "user", content: "first prompt" }),
    message("entry-2", "user-1", {
      role: "assistant",
      responseId: "assistant-1",
      content: [{ type: "text", text: "first answer" }],
    }),
  ];
  writeFileSync(file, [sessionLine, ...chat, "x".repeat(3000), ""].join("\n"));
  return file;
}

function message(id: string, parentId: string | null, content: Record<string, unknown>): string {
  return JSON.stringify({ type: "message", id, parentId, message: content });
}

/**
 * A source that got messages from other agents, a thread and a schedule: omp holds them as prompts,
 * the chat shows cards. The user steered "also the garage" while a tool ran, so the chat has it
 * before the tool's end and omp after it.
 */
function createBusyHouseScenario() {
  const dir = mkdtempSync(path.join(tmpdir(), "fork-agent-omp-house-"));
  const sessionFile = path.join(dir, "house.jsonl");
  const user = (content: string) => ({ role: "user", content });
  const answer = (responseId: string, text: string, callId?: string) => ({
    role: "assistant",
    responseId,
    content: [
      { type: "text", text },
      ...(callId ? [{ type: "toolCall", id: callId, name: "bash", arguments: {} }] : []),
    ],
  });
  const result = (toolCallId: string) => ({
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    content: [{ type: "text", text: `result of ${toolCallId}` }],
  });
  const messages: Array<[string, Record<string, unknown>]> = [
    ["e1", user("<paseo-message kind=agent-message> from another agent")],
    ["e2", answer("r1", "hello agent")],
    ["e3", user("paint the kitchen")],
    ["e4", answer("r2", "measuring", "call-1")],
    ["e5", result("call-1")],
    ["e6", user("also the garage")],
    ["e7", answer("r3", "kitchen and garage planned")],
    ["e8", user("<paseo-message kind=thread> a question beside the text")],
    ["e9", answer("r4", "answered in the thread")],
    ["e10", user("which color?")],
    ["e11", answer("r5", "sage green")],
    ["e12", user("and the door?")],
    ["e13", answer("r6", "checking the door", "call-2")],
  ];
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", id: "house", cwd: "/tmp/project" }),
      ...messages.map(([id, content], index) =>
        message(id, index === 0 ? null : messages[index - 1]![0], content),
      ),
      "",
    ].join("\n"),
  );
  const card = (callId: string): AgentTimelineItem => ({
    type: "tool_call",
    callId,
    name: "agent_message",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: null, output: null },
  });
  const said = (text: string, messageId: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    messageId,
  });
  const items: Array<[AgentTimelineItem, string?]> = [
    [card("paseo-agent-message:1")],
    [said("hello agent", "r1")],
    [{ type: "user_message", text: "paint the kitchen", messageId: "msg_1" }, "e3"],
    [said("measuring", "r2")],
    [{ type: "user_message", text: "also the garage", messageId: "msg_2" }, "e6"],
    [card("call-1")],
    [said("kitchen and garage planned", "r3")],
    [card("paseo-agent-message:2")],
    [{ type: "reasoning", text: "the thread has its answer" }],
    [{ type: "user_message", text: "which color?", messageId: "msg_3" }, "e10"],
    [said("sage green", "r5")],
    [{ type: "user_message", text: "and the door?", messageId: "msg_4" }, "e12"],
    [said("checking the door", "r6")],
    [{ ...card("call-2"), status: "running" } as AgentTimelineItem],
    [{ type: "user_message", text: "hurry up please", messageId: "msg_5" }],
  ];
  const timelineRows = items.map(([item, providerMessageId], index) => ({
    seq: index + 1,
    timestamp: "2026-07-30T10:20:30.400Z",
    item,
    providerMessageId,
  }));
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "house", nativeHandle: sessionFile },
    timelineRows,
  });
  return {
    async forkAt(seq?: number) {
      const boundary = seq ? { cursor: { epoch: "epoch-1", seq } } : undefined;
      const { strategy } = await scenario.fork(undefined, undefined, boundary);
      expect(strategy).toBe("native");
      const [handle] = scenario.resumeAgentFromPersistence.mock.calls[0] as unknown as [
        AgentPersistenceHandle,
      ];
      const entries = readFileSync(handle.nativeHandle as string, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(1)
        .map((line) => JSON.parse(line) as { id: string; message: Record<string, unknown> });
      return { entries, prompt: JSON.stringify(scenario.firstTurnPrompt()) };
    },
  };
}

test.each([
  ["the last finished answer, after cards that omp counts as prompts", 11, "e11"],
  ["an answer the user steered a message into", 7, "e7"],
  ["a tool call, with its result and the message steered meanwhile", 6, "e6"],
  ["a turn that ends without text, up to the user's next message", 9, "e9"],
])("an OMP fork ends at %s", async (_name, seq, lastEntryId) => {
  const { entries, prompt } = await createBusyHouseScenario().forkAt(seq);
  const lastIndex = Number(lastEntryId.slice(1));
  expect(entries.map((entry) => entry.id)).toEqual(
    Array.from({ length: lastIndex }, (_, index) => `e${index + 1}`),
  );
  expect(prompt).toBe('"continue from here"');
});

test("an OMP fork of a working agent holds the running call and what omp has not stored", async () => {
  const { entries, prompt } = await createBusyHouseScenario().forkAt();
  expect(entries).toHaveLength(14);
  expect(entries.at(-1)?.message).toMatchObject({ role: "toolResult", toolCallId: "call-2" });
  expect(prompt).toContain("hurry up please");
  expect(prompt).not.toContain("and the door?");
});

test("forks from the chat when the OMP session file holds nothing of it", async () => {
  const sessionFile = createSessionFile("other-session.jsonl");
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
    timelineRows: [
      timelineRow(1, { type: "assistant_message", messageId: "elsewhere", text: "lost answer" }),
    ],
  });
  await expect(scenario.fork()).resolves.toMatchObject({ strategy: "snapshot" });
  expect(JSON.stringify(scenario.firstTurnPrompt())).toContain("lost answer");
});

function createForkScenario(options?: {
  provider?: string;
  persistence?: AgentPersistenceHandle | null;
  currentModeId?: string | null;
  timelineRows?: AgentTimelineRow[];
}) {
  const provider = options?.provider ?? "omp";
  const source: ManagedAgent = Object.create(null);
  Reflect.set(source, "id", "source-agent");
  Reflect.set(source, "provider", provider);
  Reflect.set(source, "lifecycle", "running");
  Reflect.set(source, "cwd", "/tmp/project");
  Reflect.set(source, "workspaceId", "wks_1");
  Reflect.set(source, "labels", { surface: "workspace" });
  Reflect.set(source, "currentModeId", options?.currentModeId ?? "omp-build");
  Reflect.set(source, "config", {
    provider,
    cwd: "/tmp/project",
    title: "Source",
    systemPrompt: "be terse",
    modeId: "omp-build",
    model: "omp/default",
    thinkingOptionId: "omp-high",
    providerOptions: { approval_policy: "never", fallbackModel: "sonnet" },
  });
  Reflect.set(source, "session", createWrappedSourceSession());
  Reflect.set(source, "persistence", options?.persistence ?? null);

  const forked: ManagedAgent = Object.create(null);
  Reflect.set(forked, "id", "forked-agent");
  Reflect.set(forked, "provider", provider);
  Reflect.set(forked, "lifecycle", "idle");

  const resumeAgentFromPersistence = vi.fn(async () => forked);
  const createAgent = vi.fn(async () => forked);
  const streamAgent = vi.fn(() => (async function* noop() {})());

  const agentManager: AgentManager = Object.create(AgentManager.prototype);
  const getAgent = vi.fn((agentId: string) => (agentId === "source-agent" ? source : forked));
  Reflect.set(agentManager, "getAgent", getAgent);
  Reflect.set(agentManager, "ensureAgentInitialized", createTestEnsureAgentInitialized(getAgent));
  Reflect.set(
    agentManager,
    "ensureInteractiveSession",
    vi.fn(async (agentId: string) => getAgent(agentId)),
  );
  Reflect.set(agentManager, "resumeAgentFromPersistence", resumeAgentFromPersistence);
  Reflect.set(agentManager, "createAgent", createAgent);
  const timelineRows = options?.timelineRows ?? [
    timelineRow(1, { type: "user_message", text: "first prompt", messageId: "user-1" }),
    timelineRow(2, {
      type: "assistant_message",
      messageId: "assistant-1",
      text: "first answer",
    }),
  ];
  Reflect.set(agentManager, "describeTimeline", async () => ({
    epoch: "epoch-1",
    size: timelineRows.length,
    retirementCount: 0,
  }));
  Reflect.set(
    agentManager,
    "walkTimelineBack",
    async function* (_id: string, walk?: { beforeSeq?: number }) {
      for (const row of timelineRows.toReversed()) {
        if (walk?.beforeSeq === undefined || row.seq < walk.beforeSeq)
          yield { ...row, seqStart: row.seq, seqEnd: row.seq };
      }
    },
  );
  Reflect.set(agentManager, "tryRunOutOfBand", vi.fn().mockReturnValue(false));
  Reflect.set(agentManager, "hasInFlightRun", vi.fn().mockReturnValue(false));
  // Loading waits out an in-flight close; the bare prototype has no lifecycle state to wait on.
  Reflect.set(
    agentManager,
    "waitForAgentClose",
    vi.fn(async () => {}),
  );
  Reflect.set(
    agentManager,
    "reloadStalePluginSession",
    vi.fn(async () => {}),
  );
  Reflect.set(agentManager, "streamAgent", streamAgent);
  Reflect.set(
    agentManager,
    "reloadAgentSession",
    vi.fn(async () => forked),
  );

  const agentStorage: AgentStorage = Object.create(AgentStorage.prototype);
  Reflect.set(
    agentStorage,
    "get",
    vi.fn(async () => null),
  );

  return {
    fork: (
      overrides?: Partial<AgentSessionConfig>,
      labels?: Record<string, string>,
      boundary?: ForkAgentBoundary,
    ) =>
      forkAgentToSibling({
        agentManager,
        agentStorage,
        agentMessages: createAgentMessageDeliveryStub(),
        sourceAgentId: "source-agent",
        text: "continue from here",
        ...(boundary ? { boundary } : {}),
        ...(overrides ? { overrides } : {}),
        ...(labels ? { labels } : {}),
        logger: createTestLogger(),
      }),
    firstTurnPrompt: (): AgentPromptInput => streamAgent.mock.calls[0]?.[1] as AgentPromptInput,
    resumeAgentFromPersistence,
    createAgent,
  };
}

test("forks into a brand-new agent in the source's workspace via snapshot without persistence", async () => {
  const scenario = createForkScenario();

  await expect(scenario.fork()).resolves.toEqual({
    agentId: "forked-agent",
    strategy: "snapshot",
  });
  expect(scenario.createAgent).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "omp", cwd: "/tmp/project", internal: false }),
    undefined,
    expect.objectContaining({ workspaceId: "wks_1" }),
  );
  // Without a durable provider session file, the history travels as an
  // attachment: nothing depends on a provider fork primitive.
  expect(scenario.resumeAgentFromPersistence).not.toHaveBeenCalled();
});

test("carries the source's chat history on the fork's first turn via snapshot", async () => {
  const scenario = createForkScenario();

  await scenario.fork();

  const prompt = scenario.firstTurnPrompt();
  expect(Array.isArray(prompt)).toBe(true);
  const blocks = prompt as Exclude<AgentPromptInput, string>;
  expect(blocks.some((block) => block.type === "text" && block.text === "continue from here")).toBe(
    true,
  );
  const history = blocks.find(
    (block) => block.type === "text" && block.text.includes("first answer"),
  );
  expect(history).toBeDefined();
});

test("keeps the source's config when the fork stays on the same provider", async () => {
  const scenario = createForkScenario();

  await scenario.fork({ provider: "omp", model: "omp/other" });

  expect(scenario.createAgent.mock.calls[0]?.[0]).toMatchObject({
    provider: "omp",
    model: "omp/other",
    modeId: "omp-build",
    thinkingOptionId: "omp-high",
    providerOptions: { approval_policy: "never", fallbackModel: "sonnet" },
  });
});

test("drops provider-specific config when the fork switches provider", async () => {
  const scenario = createForkScenario();

  await scenario.fork({ provider: "claude", model: "opus", modeId: "plan" });

  const config = scenario.createAgent.mock.calls[0]?.[0] as AgentSessionConfig;
  expect(config).toMatchObject({
    provider: "claude",
    model: "opus",
    modeId: "plan",
    // The fork still runs where the source ran.
    cwd: "/tmp/project",
    // Provider-agnostic config survives the switch.
    systemPrompt: "be terse",
  });
  // OMP's model/mode/thinking and providerOptions would be nonsense here.
  expect(config.thinkingOptionId).toBeUndefined();
  expect(config.providerOptions).toBeUndefined();
});

test("forks an OMP source with a session file by cloning and resuming natively", async () => {
  const sessionFile = createSessionFile(
    "2026-08-12T00-00-00-000Z_019f0000-0000-7000-8000-000000000001.jsonl",
  );
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
  });

  await expect(scenario.fork()).resolves.toEqual({
    agentId: "forked-agent",
    strategy: "native",
  });

  // The fork resumes from a COPY of the source's session file...
  expect(scenario.resumeAgentFromPersistence).toHaveBeenCalledTimes(1);
  const [handle, overrides, agentId, options] = scenario.resumeAgentFromPersistence.mock
    .calls[0] as unknown as [
    AgentPersistenceHandle,
    Partial<AgentSessionConfig>,
    string | undefined,
    { workspaceId?: string; initialTitle?: string | null; labels?: Record<string, string> },
  ];
  expect(handle.provider).toBe("omp");
  expect(handle.nativeHandle).not.toBe(sessionFile);
  // ...which is a session of its own with the source's transcript. With the source's id, omp
  // would open whichever fork of that session is newest.
  const [header, ...transcript] = readFileSync(handle.nativeHandle as string, "utf8").split("\n");
  expect(handle.sessionId).not.toBe("omp-session-1");
  expect(JSON.parse(header!)).toMatchObject({
    id: handle.sessionId,
    parentSession: "omp-session-1",
  });
  expect(transcript).toEqual(readFileSync(sessionFile, "utf8").split("\n").slice(1));
  expect(handle.metadata).toMatchObject({
    cwd: "/tmp/project",
    model: "omp/default",
    modeId: "omp-build",
    thinkingOptionId: "omp-high",
    systemPrompt: "be terse",
  });
  expect(overrides).toMatchObject({
    provider: "omp",
    cwd: "/tmp/project",
    model: "omp/default",
    thinkingOptionId: "omp-high",
    modeId: "omp-build",
    internal: false,
    title: "continue from here",
  });
  expect(agentId).toBeUndefined();
  expect(options).toMatchObject({
    workspaceId: "wks_1",
    initialTitle: "continue from here",
  });
  expect(options.labels).toEqual({ "paseo.forked-at": expect.any(String) });

  // The native path never creates a fresh session and the first turn is only
  // the caller's text — no chat-history attachment.
  expect(scenario.createAgent).not.toHaveBeenCalled();
  const prompt = scenario.firstTurnPrompt();
  expect(prompt).toBe("continue from here");
});

test("forks an OMP source natively with boundary slicing when boundary is provided", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fork-agent-omp-bounded-"));
  const sessionFile = path.join(dir, "multi-turn-session.jsonl");
  const lines = [
    JSON.stringify({ type: "title", v: 1, title: "Source Title" }),
    JSON.stringify({ type: "session", id: "root", parentId: null, cwd: "/tmp/project" }),
    JSON.stringify({
      type: "message",
      id: "user-1",
      parentId: "root",
      message: { role: "user", content: "turn 1 prompt" },
    }),
    JSON.stringify({
      type: "message",
      id: "assistant-1",
      parentId: "user-1",
      message: { role: "assistant", content: [{ type: "text", text: "turn 1 answer" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "user-2",
      parentId: "assistant-1",
      message: { role: "user", content: "turn 2 prompt" },
    }),
    JSON.stringify({
      type: "message",
      id: "assistant-2",
      parentId: "user-2",
      message: { role: "assistant", content: [{ type: "text", text: "turn 2 answer" }] },
    }),
  ];
  writeFileSync(sessionFile, lines.join("\n") + "\n");

  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
    timelineRows: [
      timelineRow(1, { type: "user_message", text: "turn 1 prompt" }),
      timelineRow(2, {
        type: "assistant_message",
        messageId: "assistant-1",
        text: "turn 1 answer",
      }),
      timelineRow(3, { type: "user_message", text: "turn 2 prompt" }),
      timelineRow(4, {
        type: "assistant_message",
        messageId: "assistant-2",
        text: "turn 2 answer",
      }),
    ],
  });

  const result = await scenario.fork(undefined, undefined, {
    cursor: { epoch: "epoch-1", seq: 2 },
    messageId: "assistant-1",
  });

  expect(result).toEqual({
    agentId: "forked-agent",
    strategy: "native",
  });

  expect(scenario.resumeAgentFromPersistence).toHaveBeenCalledTimes(1);
  const [handle] = scenario.resumeAgentFromPersistence.mock.calls[0] as unknown as [
    AgentPersistenceHandle,
  ];
  expect(handle.nativeHandle).not.toBe(sessionFile);
  expect(existsSync(handle.nativeHandle as string)).toBe(true);

  const clonedContent = readFileSync(handle.nativeHandle as string, "utf8");
  expect(clonedContent).toContain("turn 1 prompt");
  expect(clonedContent).toContain("turn 1 answer");
  // Turn 2 is omitted from the sliced clone
  expect(clonedContent).not.toContain("turn 2 prompt");
  expect(clonedContent).not.toContain("turn 2 answer");
});

test("forks an OMP source natively when root event has null parentId", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fork-agent-omp-null-parent-"));
  const sessionFile = path.join(dir, "multi-turn-session-real.jsonl");
  const lines = [
    JSON.stringify({ type: "title", v: 1, title: "Source Title" }),
    JSON.stringify({ type: "session", id: "root", cwd: "/tmp/project" }),
    JSON.stringify({
      type: "thinking_level_change",
      id: "think-1",
      parentId: null,
      thinkingLevel: "high",
    }),
    JSON.stringify({
      type: "message",
      id: "user-1",
      parentId: "think-1",
      message: { role: "user", content: "turn 1 prompt" },
    }),
    JSON.stringify({
      type: "message",
      id: "assistant-1",
      parentId: "user-1",
      message: { role: "assistant", content: [{ type: "text", text: "turn 1 answer" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "user-2",
      parentId: "assistant-1",
      message: { role: "user", content: "turn 2 prompt" },
    }),
    JSON.stringify({
      type: "message",
      id: "assistant-2",
      parentId: "user-2",
      message: { role: "assistant", content: [{ type: "text", text: "turn 2 answer" }] },
    }),
  ];
  writeFileSync(sessionFile, lines.join("\n") + "\n");

  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
    timelineRows: [
      timelineRow(1, { type: "user_message", text: "turn 1 prompt" }),
      timelineRow(2, {
        type: "assistant_message",
        messageId: "assistant-1",
        text: "turn 1 answer",
      }),
      timelineRow(3, { type: "user_message", text: "turn 2 prompt" }),
      timelineRow(4, {
        type: "assistant_message",
        messageId: "assistant-2",
        text: "turn 2 answer",
      }),
    ],
  });

  const result = await scenario.fork(undefined, undefined, {
    cursor: { epoch: "epoch-1", seq: 2 },
    messageId: "assistant-1",
  });

  expect(result).toEqual({
    agentId: "forked-agent",
    strategy: "native",
  });

  const [handle] = scenario.resumeAgentFromPersistence.mock.calls[0] as unknown as [
    AgentPersistenceHandle,
  ];
  const clonedContent = readFileSync(handle.nativeHandle as string, "utf8");
  const clonedLines = clonedContent.trim().split("\n");
  expect(JSON.parse(clonedLines[0]!).type).toBe("title");
  expect(JSON.parse(clonedLines[1]!).type).toBe("session");
  expect(JSON.parse(clonedLines[2]!).type).toBe("thinking_level_change");
  expect(clonedContent).toContain("turn 1 prompt");
  expect(clonedContent).not.toContain("turn 2 prompt");
});

test("native fork carries user overrides and current mode over config mode", async () => {
  const sessionFile = createSessionFile("native-override-session.jsonl");
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
    currentModeId: "omp-code",
  });

  await scenario.fork({ provider: "omp", model: "omp/other", thinkingOptionId: "omp-low" });

  const [handle, overrides] = scenario.resumeAgentFromPersistence.mock.calls[0] as unknown as [
    AgentPersistenceHandle,
    Partial<AgentSessionConfig>,
  ];
  expect(overrides).toMatchObject({
    model: "omp/other",
    thinkingOptionId: "omp-low",
    modeId: "omp-code",
  });
  expect(handle.metadata).toMatchObject({ model: "omp/other", modeId: "omp-code" });
});

test("uses an explicit title override instead of deriving one from the prompt", async () => {
  const scenario = createForkScenario();

  await scenario.fork({ title: "Ask: what does this variable do?" });

  const config = scenario.createAgent.mock.calls[0]?.[0] as AgentSessionConfig;
  expect(config.title).toBe("Ask: what does this variable do?");
  const options = scenario.createAgent.mock.calls[0]?.[2];
  expect(options?.initialTitle).toBe("Ask: what does this variable do?");
});

test("native fork honors an explicit title override", async () => {
  const sessionFile = createSessionFile("native-title-session.jsonl");
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
  });

  await scenario.fork({ title: "Ask: why is this here?" });

  const [handle, overrides, , options] = scenario.resumeAgentFromPersistence.mock
    .calls[0] as unknown as [
    AgentPersistenceHandle,
    Partial<AgentSessionConfig>,
    string | undefined,
    { workspaceId?: string; initialTitle?: string | null },
  ];
  expect(overrides.title).toBe("Ask: why is this here?");
  expect(options.initialTitle).toBe("Ask: why is this here?");
  // The fork's handle metadata stays provider-config only; the title travels
  // as the resumed agent's initialTitle.
  expect(handle.metadata?.title).toBeUndefined();
});

test("falls back to snapshot when an OMP source's session file is missing", async () => {
  const missingFile = path.join(tmpdir(), "fork-agent-omp-missing", "gone.jsonl");
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: missingFile },
  });

  await expect(scenario.fork()).resolves.toEqual({
    agentId: "forked-agent",
    strategy: "snapshot",
  });
  expect(scenario.createAgent).toHaveBeenCalledTimes(1);
  expect(scenario.resumeAgentFromPersistence).not.toHaveBeenCalled();
});

test("falls back to snapshot when the fork switches away from OMP", async () => {
  const sessionFile = createSessionFile("native-switch-away-session.jsonl");
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
  });

  await scenario.fork({ provider: "claude", model: "opus" });

  expect(scenario.createAgent).toHaveBeenCalledTimes(1);
  expect(scenario.resumeAgentFromPersistence).not.toHaveBeenCalled();
});

test("falls back to snapshot for a non-OMP source even with a persistence handle", async () => {
  const scenario = createForkScenario({
    provider: "claude",
    persistence: {
      provider: "claude",
      sessionId: "claude-session-1",
      nativeHandle: "/tmp/some-thread.jsonl",
    },
  });

  await expect(scenario.fork()).resolves.toEqual({
    agentId: "forked-agent",
    strategy: "snapshot",
  });
  expect(scenario.createAgent).toHaveBeenCalledTimes(1);
  expect(scenario.resumeAgentFromPersistence).not.toHaveBeenCalled();
});

test("native fork passes custom labels when provided without inheriting source labels", async () => {
  const sessionFile = createSessionFile("native-labels-session.jsonl");
  const scenario = createForkScenario({
    persistence: { provider: "omp", sessionId: "omp-session-1", nativeHandle: sessionFile },
  });

  await scenario.fork(undefined, {
    "paseo.selection-ask": "1",
    "paseo.parent-agent-id": "source-agent",
  });

  const options = scenario.resumeAgentFromPersistence.mock.calls[0]?.[3];
  expect(options?.labels).toEqual({
    "paseo.selection-ask": "1",
    "paseo.parent-agent-id": "source-agent",
    "paseo.forked-at": expect.any(String),
  });
});

test("snapshot fork passes custom labels when provided", async () => {
  const scenario = createForkScenario();

  await scenario.fork(undefined, { "paseo.selection-ask": "1" });

  const options = scenario.createAgent.mock.calls[0]?.[2];
  expect(options?.labels).toEqual({ "paseo.selection-ask": "1" });
});

/** A manager with an agent the user has changed since it started, and every session it opened. */
async function createChangedAgent(provider: "omp" | "claude") {
  const directory = mkdtempSync(path.join(tmpdir(), "thread-fork-"));
  const opened: Array<{ config: Partial<AgentSessionConfig>; resumed: boolean }> = [];
  const open = (config: Partial<AgentSessionConfig>, resumed: boolean) => {
    opened.push({ config: { ...config }, resumed });
    let mode = config.modeId ?? null;
    return {
      provider,
      id: `session-${opened.length}`,
      capabilities: {
        supportsStreaming: true,
        supportsPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
      },
      subscribe: () => () => {},
      streamHistory: async function* () {},
      getRuntimeInfo: async () => ({ provider, sessionId: "s" }),
      getAvailableModes: async () => [],
      getCurrentMode: async () => mode,
      setMode: async (next: string) => void (mode = next),
      setModel: async (model: string | null) => ({ model }),
      setThinkingOption: async () => {},
      applyOptions: async () => ({}),
      getPendingPermissions: () => [],
      describePersistence: () => ({
        provider,
        sessionId: "s",
        nativeHandle: createSessionFile("chat.jsonl"),
      }),
      interrupt: async () => {},
      close: async () => {},
    } as unknown as AgentSession;
  };
  const client = {
    provider,
    capabilities: { supportsMcpServers: true },
    isAvailable: async () => true,
    fetchCatalog: async () => ({ models: [], modes: [] }),
    createSession: async (config: AgentSessionConfig) => open(config, false),
    resumeSession: async (_handle: unknown, config: Partial<AgentSessionConfig>) =>
      open(config, true),
  } as unknown as AgentClient;
  const agentStorage = new AgentStorage(path.join(directory, "agents"), createTestLogger());
  const agentManager = new AgentManager({
    clients: { omp: client, claude: client },
    registry: agentStorage,
    logger: createTestLogger(),
  });
  const { id } = await agentManager.createAgent(
    {
      provider,
      cwd: directory,
      model: "first-model",
      thinkingOptionId: "low",
      modeId: "default",
      mcpServers: { mail: { type: "stdio", command: "mail" } },
    },
    undefined,
    { workspaceId: "wks_1" },
  );
  await agentManager.applyAgentConfig(id, {
    modelId: "second-model",
    thinkingOptionId: "high",
    modeId: "full",
    options: { fast_mode: true },
  });
  const fork = (picked?: QueuedProviderSwitch) =>
    openThreadFork({
      agentManager,
      agentStorage,
      sourceAgentId: id,
      title: "Thread: Why?",
      session: null,
      ...(picked ? { picked } : {}),
    });
  return { agentManager, id, opened, fork };
}

test.each(["omp", "claude"] as const)(
  "a thread's %s fork has all that the original has at that moment, and keeps it",
  async (provider) => {
    const { agentManager, id, opened, fork } = await createChangedAgent(provider);
    const { agentId, attachments } = await fork();
    const taken = {
      model: "second-model",
      thinkingOptionId: "high",
      modeId: "full",
      providerOptions: { fast_mode: true },
      mcpServers: { mail: { type: "stdio", command: "mail" } },
    };
    expect(opened.at(-1)).toMatchObject({ resumed: provider === "omp", config: taken });
    expect(attachments).toHaveLength(provider === "omp" ? 0 : 1);
    await agentManager.applyAgentConfig(id, { modelId: "third-model", thinkingOptionId: "low" });
    const forked = agentManager.getAgent(agentId);
    expect(forked).toMatchObject({
      config: taken,
      background: true,
      workspaceId: "wks_1",
      labels: { "paseo.parent-agent-id": id },
    });
    expect(forked?.internal).not.toBe(true);
  },
);

test("a thread's fork starts on the provider the user has picked and not used yet", async () => {
  const { opened, fork } = await createChangedAgent("omp");
  const { attachments } = await fork({
    provider: "claude",
    model: "opus",
    modeId: null,
    thinkingOptionId: "max",
  });
  const { config, resumed } = opened.at(-1)!;
  expect(resumed).toBe(false);
  expect(attachments).toHaveLength(1);
  expect(config).toMatchObject({ provider: "claude", model: "opus", thinkingOptionId: "max" });
  expect(config.modeId).not.toBe("full");
  expect(config.providerOptions?.fast_mode).toBeUndefined();
  expect(config.mcpServers).toHaveProperty("mail");
});
