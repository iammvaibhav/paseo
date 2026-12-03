import { EventEmitter } from "node:events";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentManagerEvent, ManagedAgent } from "../../../agent/agent-manager.js";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import { MISSING_LIVE_VOICE_KEY_MESSAGE, type LiveVoiceConfig } from "./config.js";
import type { LiveSocket } from "./connection.js";
import { LiveVoiceSession, type LiveAgentManager, type LiveVoiceDeps } from "./session.js";

const API_KEY = "AIzaSyFakeFakeFakeFakeFakeFakeFake12345";
const AGENT_ID = "11111111-1111-4111-8111-111111111111";

class FakeSocket extends EventEmitter implements LiveSocket {
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  closeCode: number | null = null;

  constructor(
    readonly url: string,
    readonly apiKey: string,
    private readonly answerSetup: boolean,
  ) {
    super();
    queueMicrotask(() => this.emit("open"));
  }

  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  send(data: string): void {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    if (message.setup && this.answerSetup) this.serverSend({ setupComplete: {} });
  }

  close(code?: number): void {
    this.closeCode = code ?? 1000;
    this.readyState = 3;
    queueMicrotask(() => this.emit("close", code ?? 1000, Buffer.from("")));
  }

  serverSend(message: Record<string, unknown>): void {
    queueMicrotask(() => this.emit("message", Buffer.from(JSON.stringify(message))));
  }

  serverClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  messagesOf(key: string): Array<Record<string, unknown>> {
    return this.sent.filter((message) => key in message);
  }
}

class FakeAgentManager {
  timeline: AgentTimelineItem[] = [];
  appended: AgentTimelineItem[] = [];
  inFlight = false;
  lastReply: string | null = "The agent's final answer.";
  private readonly subscribers = new Set<(event: AgentManagerEvent) => void>();

  readonly api = {
    getAgent: () => null,
    fetchTimeline: async () => ({
      rows: this.timeline.map((item) => ({ item })),
      hasOlder: false,
    }),
    appendTimelineItem: async (_agentId: string, item: AgentTimelineItem) => {
      this.appended.push(item);
      return { seq: this.appended.length, epoch: "e", retirementCount: 0 };
    },
    subscribe: (callback: (event: AgentManagerEvent) => void) => {
      this.subscribers.add(callback);
      return () => this.subscribers.delete(callback);
    },
    hasInFlightRun: () => this.inFlight,
    getLastAssistantMessage: async () => this.lastReply,
  } as unknown as LiveAgentManager;

  emit(event: AgentManagerEvent): void {
    for (const subscriber of this.subscribers) subscriber(event);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }
}

function enabledConfig(overrides: Partial<LiveVoiceConfig> = {}): LiveVoiceConfig {
  return { enabled: true, apiKey: API_KEY, model: "gemini-4-live", voice: "Puck", ...overrides };
}

function createHarness(options: { config?: LiveVoiceConfig; answerSetup?: boolean } = {}) {
  const manager = new FakeAgentManager();
  const sockets: FakeSocket[] = [];
  const emitted: SessionOutboundMessage[] = [];
  const dispatched: Array<{ agentId: string; prompt: string; messageId: string }> = [];
  const ended = vi.fn();
  const deps: LiveVoiceDeps = {
    agentManager: manager.api,
    loadAgent: async () =>
      ({
        id: AGENT_ID,
        provider: "claude",
        cwd: "/work/project",
        lifecycle: "idle",
        pendingPermissions: new Map(),
        config: { title: "Fix the build", model: "opus" },
      }) as unknown as ManagedAgent,
    dispatchPrompt: async (input) => {
      dispatched.push(input);
    },
    logger: pino({ level: "silent" }),
    getConfig: () => options.config ?? enabledConfig(),
    resolveSecret: async (value) => value,
    emit: (message) => emitted.push(message),
    onEnded: ended,
    socketFactory: (url, apiKey) => {
      const socket = new FakeSocket(url, apiKey, options.answerSetup ?? true);
      sockets.push(socket);
      return socket;
    },
    setupTimeoutMs: 2_000,
  };
  const session = new LiveVoiceSession(deps);
  const ofType = <T extends SessionOutboundMessage["type"]>(type: T) =>
    emitted.filter((message): message is Extract<SessionOutboundMessage, { type: T }> => {
      return message.type === type;
    });
  return { session, manager, sockets, emitted, dispatched, ended, ofType };
}

function statesOf(messages: Array<{ payload: { state: string } }>): string[] {
  return messages.map((message) => message.payload.state);
}

function serverContent(content: Record<string, unknown>): Record<string, unknown> {
  return { serverContent: content };
}

async function started(options: Parameters<typeof createHarness>[0] = {}) {
  const harness = createHarness(options);
  await harness.session.start(AGENT_ID);
  return { ...harness, socket: harness.sockets[0]! };
}

const sessions: LiveVoiceSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.stop()));
});

async function startedTracked(options: Parameters<typeof createHarness>[0] = {}) {
  const harness = await started(options);
  sessions.push(harness.session);
  return harness;
}

describe("LiveVoiceSession", () => {
  test("opens Gemini with the fast-mode setup, tools, transcription, resumption and compression", async () => {
    const { socket, ofType } = await startedTracked();
    expect(socket.apiKey).toBe(API_KEY);
    const setup = (socket.sent[0] as { setup: Record<string, unknown> }).setup;
    expect(setup.model).toBe("models/gemini-4-live");
    expect(setup).not.toHaveProperty("thinkingConfig");
    expect(setup.generationConfig).not.toHaveProperty("thinkingConfig");
    expect(setup.generationConfig).toMatchObject({
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
    });
    expect(setup.inputAudioTranscription).toEqual({});
    expect(setup.outputAudioTranscription).toEqual({});
    expect(setup.sessionResumption).toEqual({});
    expect(setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    const [{ functionDeclarations }] = setup.tools as [
      { functionDeclarations: Array<{ name: string; behavior: string }> },
    ];
    expect(functionDeclarations.map((tool) => [tool.name, tool.behavior])).toEqual([
      ["read_transcript", "BLOCKING"],
      ["ask_agent", "NON_BLOCKING"],
    ]);
    const instruction = (setup.systemInstruction as { parts: Array<{ text: string }> }).parts[0]!
      .text;
    expect(instruction).toContain("Fix the build");
    expect(instruction).toContain("/work/project");
    expect(ofType("voice.live.status").map((m) => m.payload.state)).toEqual(["ready"]);
  });

  test("rejects start with a clear error when no key is configured, and never opens a socket", async () => {
    const harness = createHarness({ config: enabledConfig({ apiKey: null, enabled: false }) });
    await expect(harness.session.start(AGENT_ID)).rejects.toThrow(MISSING_LIVE_VOICE_KEY_MESSAGE);
    expect(harness.sockets).toHaveLength(0);
  });

  test("a setup failure never leaks the API key in the error", async () => {
    const harness = createHarness({ answerSetup: false });
    const starting = harness.session.start(AGENT_ID);
    await vi.waitFor(() => expect(harness.sockets).toHaveLength(1));
    harness.sockets[0]!.serverClose(1007, `Invalid argument key=${API_KEY}`);
    const error = await starting.catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("1007");
    expect((error as Error).message).not.toContain(API_KEY);
  });

  test("forwards PCM16 16 kHz audio as realtimeInput and resamples other rates", async () => {
    const { session, socket } = await startedTracked();
    const pcm16k = Buffer.alloc(640, 1).toString("base64");
    session.handleAudioChunk(pcm16k, "audio/pcm;rate=16000;bits=16", false);
    expect(socket.messagesOf("realtimeInput")[0]).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm16k } },
    });
    const pcm48k = Buffer.alloc(1920, 1).toString("base64");
    session.handleAudioChunk(pcm48k, "audio/pcm;rate=48000;bits=16", false);
    const resampled = socket.messagesOf("realtimeInput")[1] as {
      realtimeInput: { audio: { data: string } };
    };
    expect(Buffer.from(resampled.realtimeInput.audio.data, "base64").length).toBeLessThan(1920);
  });

  test("drops audio while reconnecting", async () => {
    const { session, socket, sockets } = await startedTracked();
    socket.serverSend({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
    socket.serverSend({ goAway: { timeLeft: "5s" } });
    await Promise.resolve();
    await Promise.resolve();
    session.handleAudioChunk(Buffer.alloc(640).toString("base64"), "audio/pcm;rate=16000", false);
    expect(socket.messagesOf("realtimeInput")).toHaveLength(0);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
  });

  test("turns model audio into streamed audio_output chunks closed by a silence chunk", async () => {
    const { socket, ofType } = await startedTracked();
    const audio = Buffer.alloc(960, 3).toString("base64");
    const part = {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: audio } }] },
    };
    socket.serverSend(serverContent(part));
    socket.serverSend(serverContent(part));
    socket.serverSend(serverContent({ turnComplete: true }));
    await vi.waitFor(() => expect(ofType("audio_output")).toHaveLength(3));
    const chunks = ofType("audio_output").map((message) => message.payload);
    expect(chunks.map((chunk) => chunk.stream)).toEqual([true, true, true]);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(chunks.map((chunk) => chunk.isLastChunk)).toEqual([false, false, true]);
    expect(new Set(chunks.map((chunk) => chunk.groupId)).size).toBe(1);
    expect(chunks.every((chunk) => chunk.format === "pcm" && chunk.isVoiceMode)).toBe(true);
    expect(Buffer.from(chunks[2]!.audio, "base64")).toEqual(Buffer.alloc(480));
    expect(chunks[0]!.audio).toBe(audio);

    // A turn without audio emits nothing, and the next audio starts a new group.
    socket.serverSend(serverContent({ turnComplete: true }));
    socket.serverSend(serverContent(part));
    await vi.waitFor(() => expect(ofType("audio_output")).toHaveLength(4));
    const next = ofType("audio_output")[3]!.payload;
    expect(next.chunkIndex).toBe(0);
    expect(next.groupId).not.toBe(chunks[0]!.groupId);
  });

  test("mirrors the transcripts into the timeline, user first, on turnComplete and on interrupted", async () => {
    const { socket, manager } = await startedTracked();
    socket.serverSend(serverContent({ inputTranscription: { text: "How is " } }));
    socket.serverSend(serverContent({ outputTranscription: { text: "The build " } }));
    socket.serverSend(serverContent({ inputTranscription: { text: "the build?" } }));
    socket.serverSend(serverContent({ outputTranscription: { text: "is green." } }));
    socket.serverSend(serverContent({ turnComplete: true }));
    await vi.waitFor(() => expect(manager.appended).toHaveLength(2));
    expect(manager.appended.map((item) => [item.type, "text" in item ? item.text : ""])).toEqual([
      ["user_message", "How is the build?"],
      ["assistant_message", "The build is green."],
    ]);
    for (const item of manager.appended) {
      expect(item).toMatchObject({ voiceMirrorKind: "qa" });
      expect((item as { messageId: string }).messageId).toMatch(/^voice:/);
    }

    socket.serverSend(serverContent({ inputTranscription: { text: "  " } }));
    socket.serverSend(serverContent({ outputTranscription: { text: "Half a sen" } }));
    socket.serverSend(serverContent({ interrupted: true }));
    await vi.waitFor(() => expect(manager.appended).toHaveLength(3));
    expect(manager.appended[2]).toMatchObject({ type: "assistant_message", text: "Half a sen" });
  });

  test("holds voice rows while the agent has a run in flight and appends them in order once it is idle", async () => {
    const { socket, manager, ofType } = await startedTracked();
    manager.inFlight = true;
    socket.serverSend(serverContent({ inputTranscription: { text: "Still working?" } }));
    socket.serverSend(serverContent({ outputTranscription: { text: "Yes, it is." } }));
    socket.serverSend(serverContent({ turnComplete: true }));
    socket.serverSend(serverContent({ inputTranscription: { text: "Okay." } }));
    socket.serverSend(serverContent({ turnComplete: true }));
    // Frames are handled in order, so once this audio is out the turns above were flushed.
    socket.serverSend(
      serverContent({
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] },
      }),
    );
    await vi.waitFor(() => expect(ofType("audio_output").length).toBeGreaterThan(0));
    // Rows written into a running turn would split the agent's streamed reply around them.
    expect(manager.appended).toHaveLength(0);

    manager.inFlight = false;
    manager.emit({ type: "agent_state", agent: {} } as AgentManagerEvent);
    await vi.waitFor(() => expect(manager.appended).toHaveLength(3));
    expect(manager.appended.map((item) => ("text" in item ? item.text : ""))).toEqual([
      "Still working?",
      "Yes, it is.",
      "Okay.",
    ]);
    expect(manager.subscriberCount).toBe(0);
  });

  test("signals speaking from voiceActivity and flushes playback when interrupted without activity", async () => {
    const { socket, ofType } = await startedTracked();
    socket.serverSend({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serverSend({ voiceActivity: { type: "ACTIVITY_END" } });
    await vi.waitFor(() => expect(ofType("voice_input_state")).toHaveLength(2));
    expect(ofType("voice_input_state").map((m) => m.payload.isSpeaking)).toEqual([true, false]);
    socket.serverSend(serverContent({ interrupted: true }));
    await vi.waitFor(() => expect(ofType("voice_input_state")).toHaveLength(4));
    expect(ofType("voice_input_state").map((m) => m.payload.isSpeaking)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  test("answers read_transcript blocking, without a scheduling field", async () => {
    const { socket, manager } = await startedTracked();
    manager.timeline = [
      { type: "user_message", text: "Please fix the build", messageId: "m1" },
      { type: "assistant_message", text: "Fixed it by pinning the toolchain." },
    ];
    socket.serverSend({
      toolCall: { functionCalls: [{ id: "c1", name: "read_transcript", args: {} }] },
    });
    await vi.waitFor(() => expect(socket.messagesOf("toolResponse")).toHaveLength(1));
    const response = (
      socket.messagesOf("toolResponse")[0] as {
        toolResponse: {
          functionResponses: Array<{ id: string; name: string; response: Record<string, unknown> }>;
        };
      }
    ).toolResponse.functionResponses[0]!;
    expect(response.id).toBe("c1");
    expect(response.response).not.toHaveProperty("scheduling");
    const output = response.response.output as {
      page: number;
      hasOlder: boolean;
      transcript: string;
    };
    expect(output.page).toBe(0);
    expect(output.hasOlder).toBe(false);
    expect(output.transcript).toContain("[User] Please fix the build");
    expect(output.transcript).toContain("[Assistant] Fixed it by pinning the toolchain.");
  });

  interface ToolResponses {
    toolResponse: {
      functionResponses: Array<{
        id: string;
        response: { output: Record<string, unknown>; scheduling?: string };
      }>;
    };
  }

  function askCall(id: string, question: string): Record<string, unknown> {
    return { toolCall: { functionCalls: [{ id, name: "ask_agent", args: { question } }] } };
  }

  function deliver(manager: FakeAgentManager, messageId: string): void {
    manager.inFlight = true;
    manager.emit({
      type: "agent_stream",
      agentId: AGENT_ID,
      event: {
        type: "timeline",
        provider: "claude",
        item: { type: "user_message", text: "Asked by voice: q", clientMessageId: messageId },
      },
    } as AgentManagerEvent);
  }

  test("ask_agent: dispatches once, dedupes a second call, and answers WHEN_IDLE when the agent finishes", async () => {
    const { socket, manager, dispatched, ofType } = await startedTracked();
    socket.serverSend(serverContent({ inputTranscription: { text: "Think deeply about it" } }));
    socket.serverSend(askCall("a1", "Why is the build slow?"));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]!.agentId).toBe(AGENT_ID);
    expect(dispatched[0]!.prompt).toContain("Why is the build slow?");
    expect(dispatched[0]!.prompt).toContain("lead with the answer");
    expect(manager.appended).toHaveLength(1); // flushed before dispatching
    expect(ofType("voice.live.status").map((m) => m.payload.state)).toEqual([
      "ready",
      "asking_agent",
    ]);

    socket.serverSend(askCall("a2", "Why is the build slow?"));
    await vi.waitFor(() => expect(socket.messagesOf("toolResponse")).toHaveLength(1));
    const duplicate = (socket.messagesOf("toolResponse")[0] as ToolResponses).toolResponse
      .functionResponses[0]!;
    expect(duplicate.id).toBe("a2");
    expect(duplicate.response.output.status).toBe("already_asking");
    expect(duplicate.response.scheduling).toBe("WHEN_IDLE");
    expect(dispatched).toHaveLength(1);

    deliver(manager, dispatched[0]!.messageId);
    manager.inFlight = false;
    manager.emit({ type: "agent_state", agent: {} } as AgentManagerEvent);
    await vi.waitFor(() => expect(socket.messagesOf("toolResponse")).toHaveLength(2));
    const answer = (socket.messagesOf("toolResponse")[1] as ToolResponses).toolResponse
      .functionResponses[0]!;
    expect(answer.id).toBe("a1");
    expect(answer.response.output).toEqual({ reply: "The agent's final answer." });
    expect(answer.response.scheduling).toBe("WHEN_IDLE");
    await vi.waitFor(() => expect(statesOf(ofType("voice.live.status")).length).toBe(3));
    expect(statesOf(ofType("voice.live.status"))).toEqual(["ready", "asking_agent", "ready"]);
    expect(manager.subscriberCount).toBe(0);
  });

  test("ask_agent: waits for the voice model's sentence around the call, so it lands whole before the question", async () => {
    const { socket, manager, dispatched, ofType } = await startedTracked();
    socket.serverSend(serverContent({ inputTranscription: { text: "Ask the agent." } }));
    socket.serverSend(serverContent({ outputTranscription: { text: "I'll ask the agent to " } }));
    socket.serverSend(askCall("a1", "What is 17 * 23?"));
    socket.serverSend(serverContent({ outputTranscription: { text: "do the calculation now." } }));
    // Frames are handled in order, so once this audio is out the call above was seen.
    socket.serverSend(
      serverContent({
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] },
      }),
    );
    await vi.waitFor(() => expect(ofType("audio_output").length).toBeGreaterThan(0));
    expect(dispatched).toHaveLength(0);

    socket.serverSend(serverContent({ turnComplete: true }));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(manager.appended.map((item) => ("text" in item ? item.text : ""))).toEqual([
      "Ask the agent.",
      "I'll ask the agent to do the calculation now.",
    ]);
  });

  test("ask_agent: waits for the agent while its run is still in flight after delivery", async () => {
    const { socket, manager, dispatched } = await startedTracked();
    socket.serverSend(askCall("a1", "Check the tests"));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    deliver(manager, dispatched[0]!.messageId);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(socket.messagesOf("toolResponse")).toHaveLength(0);
  });

  test("ask_agent: never passes off an older message as the answer when the turn failed", async () => {
    const { socket, manager, dispatched } = await startedTracked();
    socket.serverSend(askCall("a1", "Check the tests"));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    const messageId = dispatched[0]!.messageId;
    manager.timeline = [
      { type: "assistant_message", text: "An older answer about something else." },
      { type: "user_message", text: "Asked by voice: Check the tests", clientMessageId: messageId },
      { type: "assistant_message", text: "Spoken aside.", voiceMirrorKind: "qa" },
      { type: "error", message: "provider crashed" },
    ];
    deliver(manager, messageId);
    manager.inFlight = false;
    manager.emit({ type: "agent_state", agent: {} } as AgentManagerEvent);
    await vi.waitFor(() => expect(socket.messagesOf("toolResponse")).toHaveLength(1));
    const answer = (socket.messagesOf("toolResponse")[0] as ToolResponses).toolResponse
      .functionResponses[0]!;
    expect(answer.response.output).toEqual({
      reply: "The agent's turn ended with an error: provider crashed",
    });
  });

  test("ask_agent: answers early when the agent needs a permission, then injects the final reply", async () => {
    const { socket, manager, dispatched } = await startedTracked();
    socket.serverSend(askCall("a1", "Run the migration"));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    deliver(manager, dispatched[0]!.messageId);
    manager.emit({
      type: "agent_stream",
      agentId: AGENT_ID,
      event: {
        type: "permission_requested",
        provider: "claude",
        request: {
          id: "p1",
          provider: "claude",
          name: "Bash",
          kind: "tool",
          title: "Run migrate",
        },
      },
    } as AgentManagerEvent);
    await vi.waitFor(() => expect(socket.messagesOf("toolResponse")).toHaveLength(1));
    const early = (socket.messagesOf("toolResponse")[0] as ToolResponses).toolResponse
      .functionResponses[0]!;
    expect(early.response.output.status).toBe("needs_permission");
    expect(String(early.response.output.note)).toContain("Run migrate");
    expect(early.response.scheduling).toBe("WHEN_IDLE");

    manager.inFlight = false;
    manager.emit({ type: "agent_state", agent: {} } as AgentManagerEvent);
    await vi.waitFor(() => expect(socket.messagesOf("realtimeInput")).toHaveLength(1));
    const injected = (socket.messagesOf("realtimeInput")[0] as { realtimeInput: { text: string } })
      .realtimeInput.text;
    expect(injected).toContain('[The agent answered your earlier question: "Run the migration"]');
    expect(injected).toContain("The agent's final answer.");
    expect(socket.messagesOf("toolResponse")).toHaveLength(1);
  });

  test("ask_agent: injects the reply as text when Gemini cancelled the call", async () => {
    const { socket, manager, dispatched } = await startedTracked();
    socket.serverSend(askCall("a1", "Why is it slow?"));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    socket.serverSend({ toolCallCancellation: { ids: ["a1"] } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    deliver(manager, dispatched[0]!.messageId);
    manager.inFlight = false;
    manager.emit({ type: "agent_state", agent: {} } as AgentManagerEvent);
    await vi.waitFor(() => expect(socket.messagesOf("realtimeInput")).toHaveLength(1));
    const injected = (socket.messagesOf("realtimeInput")[0] as { realtimeInput: { text: string } })
      .realtimeInput.text;
    expect(injected).toBe(
      '[The agent answered your earlier question: "Why is it slow?"] The agent\'s final answer.\n\nSummarize this for the user now in a few spoken sentences.',
    );
    expect(socket.messagesOf("toolResponse")).toHaveLength(0);
  });

  test("ask_agent: injects the reply on the resumed connection when the call belongs to an older one", async () => {
    const { socket, sockets, manager, dispatched } = await startedTracked();
    socket.serverSend({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    socket.serverSend(askCall("a1", "Why is it slow?"));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    socket.serverSend({ goAway: { timeLeft: "5s" } });
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const resumed = sockets[1]!;
    await vi.waitFor(() => expect(resumed.sent).toHaveLength(1));
    deliver(manager, dispatched[0]!.messageId);
    manager.inFlight = false;
    manager.emit({ type: "agent_state", agent: {} } as AgentManagerEvent);
    await vi.waitFor(() => expect(resumed.messagesOf("realtimeInput")).toHaveLength(1));
    expect(resumed.messagesOf("toolResponse")).toHaveLength(0);
  });

  test("reconnects with the stored resumption handle on goAway", async () => {
    const { socket, sockets, ofType } = await startedTracked();
    socket.serverSend({ sessionResumptionUpdate: { newHandle: "handle-1", resumable: true } });
    socket.serverSend({ sessionResumptionUpdate: { newHandle: "handle-2", resumable: true } });
    socket.serverSend({ sessionResumptionUpdate: { newHandle: "ignored", resumable: false } });
    socket.serverSend({ goAway: { timeLeft: "10s" } });
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    await vi.waitFor(() => expect(statesOf(ofType("voice.live.status")).length).toBe(3));
    expect(statesOf(ofType("voice.live.status"))).toEqual(["ready", "reconnecting", "ready"]);
    const setup = (sockets[1]!.sent[0] as { setup: { sessionResumption: unknown } }).setup;
    expect(setup.sessionResumption).toEqual({ handle: "handle-2" });
    expect(socket.closeCode).toBe(1000);
  });

  test("an unexpected close without a handle, or with a policy code, ends the session with an error status", async () => {
    const noHandle = await startedTracked();
    noHandle.socket.serverClose(1011, "quota");
    await vi.waitFor(() => expect(noHandle.ended).toHaveBeenCalledTimes(1));
    const errorStatus = noHandle.ofType("voice.live.status").at(-1)!.payload;
    expect(errorStatus.state).toBe("error");
    expect(errorStatus.message).toContain("1011");
    expect(noHandle.session.isActive).toBe(false);

    const policy = await startedTracked();
    policy.socket.serverSend({ sessionResumptionUpdate: { newHandle: "h", resumable: true } });
    await Promise.resolve();
    policy.socket.serverClose(1008, "policy");
    await vi.waitFor(() => expect(policy.ended).toHaveBeenCalledTimes(1));
    expect(policy.sockets).toHaveLength(1);
  });

  test("stop saves pending transcripts and closes the connection", async () => {
    const { session, socket, manager } = await started();
    socket.serverSend(serverContent({ inputTranscription: { text: "One more thing" } }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await session.stop();
    expect(manager.appended).toHaveLength(1);
    expect(socket.closeCode).toBe(1000);
    expect(session.isActive).toBe(false);
  });
});
