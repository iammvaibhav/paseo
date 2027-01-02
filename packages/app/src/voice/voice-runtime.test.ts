import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { AudioEngine } from "@/audio";
import {
  createVoiceRuntime,
  type VoiceSessionAdapter,
  CHAT_VIEW_REPORT_INTERVAL_MS,
  LOST_HOST_MS,
  RELAY_HOLD_TAP_MS,
} from "@/voice/voice-runtime";
import { loadThinkingCue } from "@/voice/thinking-cue";
import { REALTIME_VOICE_VAD_CONFIG } from "@/voice/realtime-voice-config";

const CUE_MIME_TYPE = "audio/pcm;rate=16000;bits=16";
const THINKING_TONE_MIN_SILENCE_MS = 1500;
const SEGMENT_MIME_TYPE = "audio/pcm;rate=24000;bits=16";

// Resolved before fake timers install so cue loading never waits on real module IO.
const preloadedCue = await loadThinkingCue();
const loadPreloadedCue = async () => preloadedCue;

function createAudioEngineMock(): AudioEngine {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    startCapture: vi.fn().mockResolvedValue(undefined),
    stopCapture: vi.fn().mockResolvedValue(undefined),
    toggleMute: vi.fn().mockReturnValue(true),
    isMuted: vi.fn().mockReturnValue(false),
    play: vi.fn().mockResolvedValue(0.1),
    stop: vi.fn(),
    clearQueue: vi.fn(),
    isPlaying: vi.fn().mockReturnValue(false),
    streamPcm: vi.fn().mockReturnValue(500),
    stopStream: vi.fn(),
  };
}

function createSessionAdapter(serverId = "server-1"): VoiceSessionAdapter {
  return {
    serverId,
    setVoiceMode: vi.fn().mockResolvedValue(undefined),
    sendVoiceAudioChunk: vi.fn().mockResolvedValue(undefined),
    audioPlayed: vi.fn().mockResolvedValue(undefined),
    abortRequest: vi.fn().mockResolvedValue(undefined),
    setAssistantAudioPlaying: vi.fn(),
    reportLiveView: vi.fn(),
    setLiveRelayHold: vi.fn(),
    setLiveRecording: vi.fn(),
    reportLiveClient: vi.fn(),
    measureRoundTrip: vi.fn().mockResolvedValue(20),
  };
}

function createAudioPayload(args: {
  id: string;
  groupId: string;
  chunkIndex: number;
  isLastChunk: boolean;
  isVoiceMode?: boolean;
}) {
  return {
    id: args.id,
    groupId: args.groupId,
    chunkIndex: args.chunkIndex,
    isLastChunk: args.isLastChunk,
    isVoiceMode: args.isVoiceMode ?? true,
    format: "pcm",
    audio: Buffer.from(`chunk-${args.chunkIndex}`).toString("base64"),
  } as const;
}

function createLiveServerInfo(): DaemonServerInfo {
  return {
    ...createServerInfo(),
    features: {
      liveVoice: true,
      liveVoiceView: true,
      liveVoiceRelayHold: true,
      liveVoiceFleet: true,
    },
  };
}

function createStreamPayload(id: string, overrides?: { isLastChunk?: boolean }) {
  return {
    id,
    groupId: "turn-1",
    chunkIndex: 0,
    isLastChunk: overrides?.isLastChunk ?? false,
    isVoiceMode: true,
    stream: true,
    format: "pcm",
    audio: Buffer.from(new Uint8Array([1, 0, 2, 0])).toString("base64"),
  } as const;
}

function createServerInfo(): DaemonServerInfo {
  return {
    serverId: "server-1",
    hostname: "host",
    version: "1.0.0",
    capabilities: {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: true, reason: "" },
      },
    },
  };
}

function createRuntime(options?: {
  engine?: AudioEngine;
  getServerInfo?: (serverId: string) => DaemonServerInfo | null;
}) {
  const engine = options?.engine ?? createAudioEngineMock();
  const deactivateKeepAwake = vi.fn().mockResolvedValue(undefined);
  const reportLiveVoiceError = vi.fn();
  const onLiveModeSelected = vi.fn();
  const reportLiveCallLost = vi.fn();
  const runtime = createVoiceRuntime({
    engine,
    getServerInfo: options?.getServerInfo ?? (() => createServerInfo()),
    activateKeepAwake: vi.fn().mockResolvedValue(undefined),
    deactivateKeepAwake,
    reportLiveVoiceError,
    onLiveModeSelected,
    reportLiveCallLost,
    loadThinkingCue: loadPreloadedCue,
  });

  return {
    runtime,
    engine,
    deactivateKeepAwake,
    reportLiveVoiceError,
    onLiveModeSelected,
    reportLiveCallLost,
  };
}

describe("voice runtime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts voice when adapter is ready", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");

    expect(engine.initialize).toHaveBeenCalled();
    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1", {
      sendBehavior: "interrupt",
      liveMode: "assistant",
    });
    expect(engine.startCapture).toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      phase: "listening",
      isVoiceMode: true,
      activeServerId: "server-1",
      activeAgentId: "agent-1",
    });
  });

  it("streams continuous PCM chunks and waits after receiving a transcript", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleCapturePcm(new Uint8Array(32000));
    expect(runtime.getSnapshot().phase).toBe("listening");

    expect(adapter.sendVoiceAudioChunk).toHaveBeenLastCalledWith(
      expect.any(String),
      "audio/pcm;rate=16000;bits=16",
    );

    runtime.onTranscriptionResult("server-1", "hello");
    expect(runtime.getSnapshot().phase).toBe("waiting");
  });

  it("moves from listening to playing on the first assistant audio", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine: _engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onAssistantAudioStarted("server-1");

    expect(runtime.getSnapshot().phase).toBe("playing");
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(true);
  });

  it("starts playback on the first chunk before isLastChunk arrives", async () => {
    const adapter = createSessionAdapter();
    let resolvePlay!: (duration: number) => void;
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );

    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
      expect(runtime.getSnapshot().phase).toBe("playing");
      expect(adapter.audioPlayed).not.toHaveBeenCalled();
    });

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    expect(engine.play).toHaveBeenCalledTimes(1);
    resolvePlay(0.1);

    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-0");
      expect(engine.play).toHaveBeenCalledTimes(2);
    });
  });

  it("acknowledges chunks only after they are consumed and finishes after the final chunk", async () => {
    const adapter = createSessionAdapter();
    const playResolvers: Array<(duration: number) => void> = [];
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          playResolvers.push(resolve);
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();
    playResolvers.length = 0;

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
    });
    expect(adapter.audioPlayed).not.toHaveBeenCalled();

    playResolvers.shift()!(0.1);
    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-0");
      expect(engine.play).toHaveBeenCalledTimes(2);
    });

    playResolvers.shift()!(0.1);
    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-1");
      expect(runtime.getSnapshot().phase).toBe("waiting");
    });
  });

  it("leaves playback phase unchanged after assistant playback while the turn is still active", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    runtime.onAssistantAudioStarted("server-1");
    runtime.onAssistantAudioFinished("server-1");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    expect(engine.play).toHaveBeenCalled();
  });

  it("starts the thinking tone once the wait for a reply outlasts an inter-segment gap", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS - 1);
    expect(engine.play).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(engine.play).toHaveBeenCalled();
  });

  it("does not restart the thinking tone from local detection jitter while waiting", async () => {
    const adapter = createSessionAdapter();
    let resolvePlay!: (duration: number) => void;
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    expect(engine.play).toHaveBeenCalledTimes(1);
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.handleCaptureVolume(REALTIME_VOICE_VAD_CONFIG.volumeThreshold + 0.05);
    runtime.handleCaptureVolume(0);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(engine.play).toHaveBeenCalledTimes(1);

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(vi.mocked(engine.play).mock.calls[0][1]?.aborted).toBe(true);

    resolvePlay(0.1);
  });

  it("does not interrupt assistant playback on speech in queue mode", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1", { sendBehavior: "queue" });
    runtime.onAssistantAudioStarted("server-1");
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);
    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1", {
      sendBehavior: "queue",
      liveMode: "assistant",
    });
  });

  it("does not play the thinking tone in the gap between two segments of one reply", async () => {
    const adapter = createSessionAdapter();
    const engine = createAudioEngineMock();
    const played: string[] = [];
    vi.mocked(engine.play).mockImplementation(async (source: { type: string }) => {
      played.push(source.type);
      return 0.1;
    });
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "seg-1-chunk-0",
        groupId: "seg-1",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => {
      expect(runtime.getSnapshot().phase).toBe("waiting");
    });

    await vi.advanceTimersByTimeAsync(400);

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "seg-2-chunk-0",
        groupId: "seg-2",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => {
      expect(played).toContain(SEGMENT_MIME_TYPE);
    });

    const replyStart = played.indexOf(SEGMENT_MIME_TYPE);
    expect(replyStart).toBeGreaterThanOrEqual(0);
    expect(played.slice(replyStart).filter((type) => type === CUE_MIME_TYPE)).toEqual([]);
  });

  it("returns to listening after assistant playback once the turn is complete", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    runtime.onAssistantAudioStarted("server-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_completed");
    runtime.onAssistantAudioFinished("server-1");

    expect(runtime.getSnapshot().phase).toBe("listening");
    expect(engine.play).toHaveBeenCalled();
  });

  it("keeps local volume alone non-authoritative for playback interruption", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    runtime.onAssistantAudioStarted("server-1");
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.handleCaptureVolume(0.5);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(false);
    expect(adapter.abortRequest).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("playing");
  });

  it("keeps the meter white state driven by server speech detection", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleCaptureVolume(0.7);

    expect(runtime.getTelemetrySnapshot()).toMatchObject({
      volume: expect.any(Number),
      isSpeaking: false,
    });

    runtime.onServerSpeechStateChanged("server-1", true);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);

    runtime.onServerSpeechStateChanged("server-1", false);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(false);
  });

  it("stops assistant playback immediately when server speech starts", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onAssistantAudioStarted("server-1");

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).toHaveBeenCalled();
    expect(engine.clearQueue).toHaveBeenCalled();
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(false);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);
  });

  it("drops queued voice chunks that arrive after server speech interrupts playback", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
    });

    runtime.onServerSpeechStateChanged("server-1", true);
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    expect(engine.stop).toHaveBeenCalled();
    expect(engine.clearQueue).toHaveBeenCalled();
    expect(vi.mocked(adapter.audioPlayed).mock.calls.flat()).not.toContain("chunk-1");
  });

  it("keeps the composer in voice mode until cleanup completes", async () => {
    const { runtime } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");

    const stopping = runtime.stopVoice();
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(true);
    await stopping;
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(false);
  });

  it("clears speech telemetry as soon as shutdown begins", async () => {
    const { runtime } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");
    runtime.onServerSpeechStateChanged("server-1", true);

    const stopping = runtime.stopVoice();
    runtime.onServerSpeechStateChanged("server-1", false);
    runtime.handleCaptureVolume(0.7);
    expect(runtime.getTelemetrySnapshot()).toMatchObject({
      isSpeaking: false,
      segmentDuration: 0,
      volume: 0,
    });
    await stopping;
  });

  it("ignores reconnect completion during shutdown", async () => {
    const { runtime } = createRuntime();
    const adapter = createSessionAdapter();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");
    const reconnect = Promise.withResolvers<void>();
    const disable = Promise.withResolvers<void>();
    adapter.setVoiceMode = (enabled) => (enabled ? reconnect.promise : disable.promise);
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);

    const stopping = runtime.stopVoice();
    reconnect.resolve();
    await vi.advanceTimersByTimeAsync(0);
    runtime.handleCapturePcm(new Uint8Array(32));
    expect(adapter.sendVoiceAudioChunk).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
    disable.resolve();
    await stopping;
  });

  it("acknowledges audio without playing it during shutdown", async () => {
    const { runtime, engine } = createRuntime();
    const adapter = createSessionAdapter();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const stopping = runtime.stopVoice();
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "late",
        groupId: "group",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    await stopping;
    expect(adapter.audioPlayed).toHaveBeenCalledWith("late");
    expect(engine.play).not.toHaveBeenCalled();

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "next",
        groupId: "next",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => expect(adapter.audioPlayed).toHaveBeenCalledWith("next"));
  });

  it("keeps the thinking tone silent when events arrive during shutdown", async () => {
    const { runtime, engine } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");

    const stopping = runtime.stopVoice();
    runtime.onTranscriptionResult("server-1", "hello");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    await stopping;

    expect(runtime.getSnapshot().phase).toBe("disabled");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engine.play).not.toHaveBeenCalled();
  });

  it("authoritatively stops and suppresses later voice audio", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    await runtime.stopVoice();

    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(false);
    expect(engine.stopCapture).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
    expect(runtime.shouldPlayVoiceAudio("server-1")).toBe(false);
  });

  it("releases the microphone and wake lock when the daemon rejects stopping voice mode", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine, deactivateKeepAwake } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    vi.mocked(adapter.setVoiceMode).mockRejectedValue(new Error("socket closed"));

    await expect(runtime.stopVoice()).rejects.toThrow("socket closed");

    expect(engine.stopCapture).toHaveBeenCalled();
    expect(deactivateKeepAwake).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
  });

  it("rolls daemon voice mode back when capture fails after enabling it", async () => {
    const adapter = createSessionAdapter();
    const engine = createAudioEngineMock();
    vi.mocked(engine.startCapture).mockRejectedValue(new Error("audio focus unavailable"));
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await expect(runtime.startVoice("server-1", "agent-1")).rejects.toThrow(
      "audio focus unavailable",
    );

    expect(adapter.setVoiceMode).toHaveBeenNthCalledWith(1, true, "agent-1", {
      sendBehavior: "interrupt",
      liveMode: "assistant",
    });
    expect(adapter.setVoiceMode).toHaveBeenNthCalledWith(2, false);
    expect(runtime.getSnapshot().phase).toBe("disabled");
  });

  it("returns an explicit not-ready error when the adapter is missing", async () => {
    const { runtime } = createRuntime();
    await expect(runtime.startVoice("server-1", "agent-1")).rejects.toThrow(
      "Voice runtime is not ready for host server-1",
    );
  });

  it("resyncs voice mode after connection recovers", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    vi.mocked(adapter.setVoiceMode).mockClear();

    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    await Promise.resolve();

    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1", {
      sendBehavior: "interrupt",
      liveMode: "assistant",
    });
  });

  it("does not emit when the snapshot is unchanged", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const listener = vi.fn();
    const unsubscribe = runtime.subscribe(listener);

    runtime.handleCaptureVolume(0);
    runtime.handleCaptureVolume(0);

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe("live voice runtime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function startLive() {
    const adapter = createSessionAdapter();
    const created = createRuntime({ getServerInfo: () => createLiveServerInfo() });
    created.runtime.registerSession(adapter);
    await created.runtime.startVoice("server-1", "agent-1");
    return { adapter, ...created };
  }

  it.each(["hangup", "server end", "error", "unregister", "disconnect", "destroy"])(
    "%s during host enable cannot start the microphone afterwards",
    async (reason) => {
      const { runtime, engine } = createRuntime({ getServerInfo: createLiveServerInfo });
      const adapter = createSessionAdapter();
      const unregister = runtime.registerSession(adapter);
      const enabling = Promise.withResolvers<void>();
      vi.mocked(adapter.setVoiceMode).mockReturnValueOnce(enabling.promise);
      const opening = runtime.startVoice("server-1", "agent-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(adapter.setVoiceMode).toHaveBeenCalledOnce();
      switch (reason) {
        case "hangup":
          await runtime.stopVoice();
          break;
        case "unregister":
          unregister();
          break;
        case "disconnect":
          runtime.updateSessionConnection("server-1", false);
          break;
        case "destroy":
          await runtime.destroy();
          break;
        default:
          runtime.handleLiveStatus("server-1", {
            agentId: "agent-1",
            state: "error",
            message: reason === "error" ? "failed" : undefined,
          });
      }
      enabling.resolve();
      await opening;
      await vi.advanceTimersByTimeAsync(0);
      expect(engine.startCapture).not.toHaveBeenCalled();
      expect(engine.stopCapture).toHaveBeenCalled();
      expect(runtime.getSnapshot().phase).toBe("disabled");
    },
  );

  it("does not wait for a stalled hangup to release local audio or let it stop a second call", async () => {
    const { runtime, adapter, engine } = await startLive();
    const remote = Promise.withResolvers<void>();
    vi.mocked(adapter.setVoiceMode).mockReturnValueOnce(remote.promise);
    const stopping = runtime.stopVoice();
    expect(engine.stopCapture).toHaveBeenCalledOnce();
    await runtime.startVoice("server-1", "agent-2");
    remote.resolve();
    await stopping;
    expect(runtime.getSnapshot()).toMatchObject({ phase: "listening", activeAgentId: "agent-2" });
    expect(engine.stopCapture).toHaveBeenCalledOnce();
  });

  it("ignores a superseded microphone failure and keeps the new call", async () => {
    const { runtime, engine } = createRuntime({ getServerInfo: createLiveServerInfo });
    runtime.registerSession(createSessionAdapter());
    const pending = Promise.withResolvers<void>();
    vi.mocked(engine.startCapture).mockReturnValueOnce(pending.promise);
    const opening = runtime.startVoice("server-1", "old");
    await vi.advanceTimersByTimeAsync(0);
    await runtime.startVoice("server-1", "new");
    pending.reject(new Error("permission denied"));
    await opening;
    expect(runtime.getSnapshot()).toMatchObject({ activeAgentId: "new", phase: "listening" });
    expect(engine.stopCapture).toHaveBeenCalledOnce();
  });

  it("a refused reconnect ends capture and suppresses late playback", async () => {
    const { runtime, engine, adapter, reportLiveVoiceError } = await startLive();
    vi.mocked(adapter.setVoiceMode).mockRejectedValueOnce(new Error("session gone"));
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    await vi.advanceTimersByTimeAsync(0);
    runtime.handleAudioOutput("server-1", createStreamPayload("late"));
    expect(engine.streamPcm).not.toHaveBeenCalled();
    expect(engine.stopCapture).toHaveBeenCalledOnce();
    expect(reportLiveVoiceError).toHaveBeenCalledWith("session gone");
  });

  it("server hangup mid-switch cuts playback and ignores a late move and audio", async () => {
    const { runtime, engine, adapter, reportLiveVoiceError } = await startLive();
    const move = Promise.withResolvers<void>();
    vi.mocked(adapter.setVoiceMode).mockReturnValueOnce(move.promise);
    const moving = runtime.startVoice("server-1", "agent-2");
    await vi.advanceTimersByTimeAsync(0);
    runtime.handleLiveStatus("server-1", { agentId: "agent-2", state: "error" });
    runtime.handleAudioOutput("server-1", createStreamPayload("late"));
    move.resolve();
    await moving;
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.stopCapture).toHaveBeenCalledOnce();
    expect(engine.streamPcm).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
    expect(reportLiveVoiceError).not.toHaveBeenCalled();
  });

  it("marks the session live and starts even when speech providers are not ready", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime({
      getServerInfo: () => ({
        ...createLiveServerInfo(),
        capabilities: {
          voice: {
            dictation: { enabled: false, reason: "no stt" },
            voice: { enabled: false, reason: "no tts" },
          },
        },
      }),
    });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");

    expect(runtime.getSnapshot()).toMatchObject({ isVoiceMode: true, liveStatus: "ready" });
  });

  it("plays streamed chunks gaplessly without acks and finishes when the audio drains", async () => {
    const { runtime, engine, adapter } = await startLive();

    runtime.handleAudioOutput("server-1", createStreamPayload("c0"));
    const [streamedBytes, streamedMime] = vi.mocked(engine.streamPcm).mock.calls[0];
    expect(Array.from(streamedBytes)).toEqual([1, 0, 2, 0]);
    expect(streamedMime).toBe("audio/pcm;rate=24000;bits=16");
    expect(engine.play).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("playing");
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(true);

    // A later chunk pushes the drain deadline out.
    await vi.advanceTimersByTimeAsync(400);
    vi.mocked(engine.streamPcm).mockReturnValue(500);
    runtime.handleAudioOutput("server-1", createStreamPayload("c1"));
    await vi.advanceTimersByTimeAsync(400);
    expect(runtime.getSnapshot().phase).toBe("playing");

    await vi.advanceTimersByTimeAsync(101);
    expect(runtime.getSnapshot().phase).toBe("listening");
    expect(adapter.setAssistantAudioPlaying).toHaveBeenLastCalledWith(false);
    expect(adapter.audioPlayed).not.toHaveBeenCalled();
    expect(engine.streamPcm).toHaveBeenCalledTimes(2);
  });

  it("starts in the chosen mode, switches a running session, and keeps the mode after it ends", async () => {
    const adapter = createSessionAdapter();
    const { runtime, onLiveModeSelected } = createRuntime({
      getServerInfo: () => createLiveServerInfo(),
    });
    runtime.registerSession(adapter);

    await runtime.setLiveMode("relay");
    expect(onLiveModeSelected).toHaveBeenCalledWith("relay");
    expect(adapter.setVoiceMode).not.toHaveBeenCalled();

    await runtime.startVoice("server-1", "agent-1");
    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(true, "agent-1", {
      sendBehavior: "interrupt",
      liveMode: "relay",
    });

    await runtime.setLiveMode("assistant");
    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(true, "agent-1", {
      sendBehavior: "interrupt",
      liveMode: "assistant",
    });
    expect(runtime.getSnapshot()).toMatchObject({ liveMode: "assistant", isVoiceSwitching: false });

    await runtime.stopVoice();
    expect(runtime.getSnapshot()).toMatchObject({ isVoiceMode: false, liveMode: "assistant" });
  });

  it("keeps the old mode when the host refuses the switch", async () => {
    const { runtime, adapter, onLiveModeSelected } = await startLive();
    vi.mocked(adapter.setVoiceMode).mockRejectedValueOnce(new Error("Live voice is reconnecting"));

    await expect(runtime.setLiveMode("relay")).rejects.toThrow("Live voice is reconnecting");

    expect(runtime.getSnapshot()).toMatchObject({ liveMode: "assistant", isVoiceSwitching: false });
    expect(onLiveModeSelected).toHaveBeenLastCalledWith("assistant");
  });

  it("moves a running session to another agent on the same host without stopping it", async () => {
    const { runtime, adapter, engine } = await startLive();
    vi.mocked(adapter.setVoiceMode).mockClear();
    vi.mocked(engine.startCapture).mockClear();
    const { liveStartedAt: startedAt } = runtime.getSnapshot();
    expect(startedAt).not.toBeNull();

    await runtime.startVoice("server-1", "agent-2");

    expect(adapter.setVoiceMode).toHaveBeenCalledTimes(1);
    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-2", {
      sendBehavior: "interrupt",
      liveMode: "assistant",
    });
    expect(engine.startCapture).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      isVoiceMode: true,
      activeAgentId: "agent-2",
      isVoiceSwitching: false,
      liveStatus: "ready",
    });
    // The call's clock keeps running, and a provider that takes over is shown.
    expect(runtime.getSnapshot().liveStartedAt).toBe(startedAt);
    runtime.handleLiveStatus("server-1", {
      agentId: "agent-2",
      state: "asking_agent",
      provider: "gemini",
    });
    expect(runtime.getSnapshot()).toMatchObject({
      liveStatus: "asking_agent",
      liveProvider: "gemini",
    });
  });

  it("stays on the previous agent when the host refuses the move", async () => {
    const { runtime, adapter } = await startLive();
    vi.mocked(adapter.setVoiceMode).mockRejectedValueOnce(new Error("Live voice is reconnecting"));

    await expect(runtime.startVoice("server-1", "agent-2")).rejects.toThrow("reconnecting");

    expect(runtime.getSnapshot()).toMatchObject({
      isVoiceMode: true,
      activeAgentId: "agent-1",
      isVoiceSwitching: false,
    });
  });

  async function startLiveOnTwoHosts() {
    const first = createSessionAdapter("server-1");
    const second = createSessionAdapter("server-2");
    const live = createRuntime({ getServerInfo: () => createLiveServerInfo() });
    live.runtime.registerSession(first);
    live.runtime.registerSession(second);
    await live.runtime.startVoice("server-1", "wren");
    vi.mocked(first.setVoiceMode).mockClear();
    vi.mocked(live.engine.startCapture).mockClear();
    return { ...live, first, second };
  }

  it("switches to an agent on another host in the same call, which stays on the host it started on", async () => {
    const { runtime, engine, first, second } = await startLiveOnTwoHosts();
    const startedAt = runtime.getSnapshot().liveStartedAt;
    await runtime.startVoice("server-2", "guitar");
    expect(first.setVoiceMode).toHaveBeenCalledTimes(1);
    expect(first.setVoiceMode).toHaveBeenCalledWith(true, "guitar", {
      sendBehavior: "interrupt",
      liveMode: "assistant",
      agentServerId: "server-2",
    });
    expect(second.setVoiceMode).not.toHaveBeenCalled();
    expect(engine.startCapture).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      callServerId: "server-1",
      activeServerId: "server-2",
      activeAgentId: "guitar",
      previousAgent: { serverId: "server-1", agentId: "wren" },
      liveStartedAt: startedAt,
    });
    expect(runtime.isVoiceModeForAgent("server-2", "guitar")).toBe(true);

    // Words, statuses and the chat on screen still go through the host of the call.
    runtime.handleCapturePcm(new Uint8Array([1, 2]));
    expect(first.sendVoiceAudioChunk).toHaveBeenCalledTimes(1);
    runtime.handleLiveStatus("server-1", { agentId: "guitar", state: "asking_agent" });
    expect(runtime.getSnapshot().liveStatus).toBe("asking_agent");
    runtime.reportChatView("server-2", "guitar", { seq: 7, atLatest: false });
    await vi.advanceTimersByTimeAsync(CHAT_VIEW_REPORT_INTERVAL_MS);
    expect(first.reportLiveView).toHaveBeenLastCalledWith("guitar", { seq: 7, atLatest: false });
  });

  it("stays with the agent it had when the other host cannot be reached", async () => {
    const { runtime, first } = await startLiveOnTwoHosts();
    vi.mocked(first.setVoiceMode).mockRejectedValueOnce(new Error("cannot be reached"));
    await expect(runtime.startVoice("server-2", "guitar")).rejects.toThrow("cannot be reached");
    expect(runtime.getSnapshot()).toMatchObject({
      isVoiceMode: true,
      activeServerId: "server-1",
      activeAgentId: "wren",
      previousAgent: null,
      isVoiceSwitching: false,
    });
  });

  it("ends the call when its host stays away, but waits while it is the device that is offline", async () => {
    const { runtime, reportLiveCallLost, first } = await startLiveOnTwoHosts();
    await runtime.startVoice("server-2", "guitar");
    // Losing the agent's host does not touch the call.
    runtime.updateSessionConnection("server-2", false);
    await vi.advanceTimersByTimeAsync(LOST_HOST_MS * 2);
    expect(runtime.getSnapshot().isVoiceMode).toBe(true);

    runtime.updateSessionConnection("server-1", false);
    await vi.advanceTimersByTimeAsync(LOST_HOST_MS * 2);
    expect(runtime.getSnapshot().isVoiceMode).toBe(true);
    vi.mocked(first.setVoiceMode).mockClear();
    runtime.updateSessionConnection("server-1", true);
    await vi.advanceTimersByTimeAsync(LOST_HOST_MS * 2);
    expect(first.setVoiceMode).toHaveBeenCalledWith(
      true,
      "guitar",
      expect.objectContaining({ agentServerId: "server-2" }),
    );
    expect(runtime.getSnapshot().isVoiceMode).toBe(true);

    runtime.updateSessionConnection("server-2", true);
    runtime.updateSessionConnection("server-1", false);
    await vi.advanceTimersByTimeAsync(LOST_HOST_MS);
    expect(runtime.getSnapshot().isVoiceMode).toBe(false);
    expect(reportLiveCallLost.mock.calls).toEqual([[{ serverId: "server-2", agentId: "guitar" }]]);
  });

  it("goes back to the agent before this one, after any number of switches and in the next call", async () => {
    const { runtime } = await startLiveOnTwoHosts();
    const previous = () => runtime.getSnapshot().previousAgent?.agentId ?? null;
    expect(previous()).toBeNull();
    await runtime.startVoice("server-1", "docs");
    await runtime.startVoice("server-2", "guitar");
    expect(previous()).toBe("docs");
    await runtime.startVoice("server-1", "docs");
    expect(previous()).toBe("guitar");
    await runtime.stopVoice();
    await runtime.startVoice("server-1", "wren");
    expect(previous()).toBe("docs");
  });

  it("sends the chat view of the agent voice is on, at most once an interval, and again after a move", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime({ getServerInfo: () => createLiveServerInfo() });
    runtime.registerSession(adapter);
    runtime.reportChatView("server-1", "agent-1", { seq: 4, atLatest: true });
    await runtime.startVoice("server-1", "agent-1");
    expect(adapter.reportLiveView).toHaveBeenLastCalledWith("agent-1", { seq: 4, atLatest: true });

    vi.mocked(adapter.reportLiveView).mockClear();
    runtime.reportChatView("server-1", "agent-1", { seq: 10, atLatest: false });
    runtime.reportChatView("server-1", "agent-1", { seq: 12, atLatest: false });
    runtime.reportChatView("server-1", "agent-2", { seq: 40, atLatest: false });
    expect(adapter.reportLiveView).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CHAT_VIEW_REPORT_INTERVAL_MS);
    expect(adapter.reportLiveView).toHaveBeenCalledTimes(1);
    expect(adapter.reportLiveView).toHaveBeenCalledWith("agent-1", { seq: 12, atLatest: false });

    await runtime.startVoice("server-1", "agent-2");
    expect(adapter.reportLiveView).toHaveBeenLastCalledWith("agent-2", {
      seq: 40,
      atLatest: false,
    });
  });

  it("relay mode: a held Space sends on release, a tap holds until the next tap, and assistant mode leaves Space to mute", async () => {
    const { runtime, adapter } = await startLive();
    expect(runtime.pressRelayHoldKey()).toBe(false);
    await runtime.setLiveMode("relay");

    expect(runtime.pressRelayHoldKey()).toBe(true);
    expect(runtime.getSnapshot().relayHold).toBe("holding");
    expect(adapter.setLiveRelayHold).toHaveBeenLastCalledWith("agent-1", true);
    // Key repeat changes nothing.
    expect(runtime.pressRelayHoldKey()).toBe(true);
    await vi.advanceTimersByTimeAsync(RELAY_HOLD_TAP_MS);
    runtime.releaseRelayHoldKey();
    expect(runtime.getSnapshot().relayHold).toBe("off");
    expect(adapter.setLiveRelayHold).toHaveBeenLastCalledWith("agent-1", false);
    expect(adapter.setLiveRelayHold).toHaveBeenCalledTimes(2);

    runtime.pressRelayHoldKey();
    runtime.releaseRelayHoldKey();
    expect(runtime.getSnapshot().relayHold).toBe("sticky");
    expect(adapter.setLiveRelayHold).toHaveBeenCalledTimes(3);
    runtime.pressRelayHoldKey();
    expect(runtime.getSnapshot().relayHold).toBe("off");
    expect(adapter.setLiveRelayHold).toHaveBeenLastCalledWith("agent-1", false);
    runtime.releaseRelayHoldKey();
    expect(adapter.setLiveRelayHold).toHaveBeenCalledTimes(4);
  });

  it("cuts streamed audio when the user barges in, and ignores the stale drain timer", async () => {
    const { runtime, engine, adapter } = await startLive();
    runtime.handleAudioOutput("server-1", createStreamPayload("c0"));
    expect(runtime.getSnapshot().phase).toBe("playing");

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stopStream).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("listening");
    expect(adapter.setAssistantAudioPlaying).toHaveBeenLastCalledWith(false);

    vi.mocked(adapter.setAssistantAudioPlaying).mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.setAssistantAudioPlaying).not.toHaveBeenCalled();
  });

  it("barges in on a live session even when the send behavior is queue", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime({ getServerInfo: () => createLiveServerInfo() });
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1", { sendBehavior: "queue" });
    runtime.handleAudioOutput("server-1", createStreamPayload("c0"));

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stopStream).toHaveBeenCalled();
  });

  it("never plays the thinking cue in a live session", async () => {
    const { runtime, engine } = await startLive();

    runtime.onTranscriptionResult("server-1", "hello");
    runtime.handleCaptureVolume(0.5);
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS + 100);

    expect(engine.play).not.toHaveBeenCalled();
  });

  it("keeps listening state when the agent's turns start and end during a live session", async () => {
    const { runtime } = await startLive();

    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("listening");
  });

  it("stops streamed audio when voice is stopped", async () => {
    const { runtime, engine } = await startLive();
    runtime.handleAudioOutput("server-1", createStreamPayload("c0"));

    await runtime.stopVoice();

    expect(engine.stopStream).toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({ isVoiceMode: false, liveStatus: null });
  });

  it("tracks live status pushes for the active agent", async () => {
    const { runtime } = await startLive();

    runtime.handleLiveStatus("server-1", { agentId: "agent-1", state: "asking_agent" });
    expect(runtime.getSnapshot().liveStatus).toBe("asking_agent");

    runtime.handleLiveStatus("server-1", { agentId: "other", state: "reconnecting" });
    expect(runtime.getSnapshot().liveStatus).toBe("asking_agent");

    runtime.handleLiveStatus("server-1", { agentId: "agent-1", state: "reconnecting" });
    expect(runtime.getSnapshot().liveStatus).toBe("reconnecting");
  });

  it("stops voice locally and reports the message when the live session errors", async () => {
    const { runtime, engine, adapter, reportLiveVoiceError } = await startLive();
    vi.mocked(adapter.setVoiceMode).mockClear();

    runtime.handleLiveStatus("server-1", {
      agentId: "agent-1",
      state: "error",
      message: "Gemini quota exceeded",
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(engine.stopCapture).toHaveBeenCalled();
    expect(engine.stopStream).toHaveBeenCalled();
    expect(adapter.setVoiceMode).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({ isVoiceMode: false, phase: "disabled" });
    expect(reportLiveVoiceError).toHaveBeenCalledWith("Gemini quota exceeded");
  });
});
