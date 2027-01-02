import { expect, onTestFinished, test, vi } from "vitest";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";
import { createAudioEngine } from "./audio-engine.web";
import { createDictationAudioSource } from "@/dictation/audio-source.web";
import { createDictationStoreHarness } from "@/test-utils/dictation-store-harness";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import { createVoiceRuntime } from "@/voice/voice-runtime";
import { loadThinkingCue } from "@/voice/thinking-cue";
import { bindAudioLifetime, releaseChatAudio } from "./session-lifetime";

function bindSessions() {
  const { mic, engine } = setup();
  const runtime = createVoiceRuntime({
    engine,
    getServerInfo: (serverId) => ({
      serverId,
      hostname: null,
      version: null,
      features: { liveVoice: true },
    }),
    activateKeepAwake: async () => {},
    deactivateKeepAwake: async () => {},
    reportLiveVoiceError: vi.fn(),
    reportLiveCallLost: vi.fn(),
    loadThinkingCue,
  });
  runtime.registerSession({
    serverId: "host",
    setVoiceMode: async () => {},
    sendVoiceAudioChunk: async () => {},
    audioPlayed: async () => {},
    abortRequest: async () => {},
    setAssistantAudioPlaying() {},
    reportLiveView() {},
    setLiveRelayHold() {},
    setLiveRecording() {},
    reportLiveClient() {},
    measureRoundTrip: async () => 0,
  });
  const { store, input } = createDictationStoreHarness(
    createFakeDictationDaemon({ connected: false }),
    { createAudioSource: createDictationAudioSource },
  );
  const previous = window.paseoDesktop;
  let power!: (state: unknown) => void;
  window.paseoDesktop = {
    events: {
      on(event, handler) {
        if (event === "system-power") power = handler;
        return () => {};
      },
    },
  };
  const unbind = bindAudioLifetime(runtime, store);
  onTestFinished(async () => {
    unbind();
    window.paseoDesktop = previous;
    await runtime.destroy();
  });
  return { mic, engine, runtime, store, input, power };
}

test.each(["pagehide", "sleep", "close chat", "server end"])(
  "%s releases real Web Audio resources, even after moving the call",
  async (reason) => {
    const { mic, runtime, power } = bindSessions();
    await runtime.startVoice("host", "first");
    await runtime.startVoice("host", "second");
    releaseChatAudio("host", { kind: "agent", agentId: "first" });
    expect(mic.openedStreams).toHaveLength(1);
    const track = mic.openedStreams[0].getTracks()[0];
    expect(track.readyState).toBe("live");
    switch (reason) {
      case "pagehide":
        window.dispatchEvent(new PageTransitionEvent("pagehide"));
        break;
      case "sleep":
        power("suspend");
        power("resume");
        break;
      case "close chat":
        releaseChatAudio("host", { kind: "agent", agentId: "second" });
        break;
      default:
        runtime.handleLiveStatus("host", { agentId: "second", state: "error" });
    }
    expect(track.readyState).toBe("ended");
    await vi.waitFor(() => {
      expect(mic.openedContexts.map((c) => c.state)).toEqual(["closed", "closed"]);
      expect(runtime.getSnapshot().phase).toBe("disabled");
    });
  },
);

test("wake closes and logs an orphaned voice mic but leaves a real dictation alone", async () => {
  const { engine, store, input, mic, power } = bindSessions();
  await store.start(input("agent:host:A"));
  await engine.startCapture();
  const warn = vi.spyOn(console, "warn");
  onTestFinished(() => {
    warn.mockRestore();
  });
  power("resume");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("without an active voice session"));
  expect(mic.openedStreams.map((s) => s.getTracks()[0].readyState)).toEqual(["live", "ended"]);
  power("suspend");
  power("resume");
  await vi.waitFor(() =>
    expect(mic.openedContexts.map((c) => c.state)).toEqual(["closed", "closed"]),
  );
  expect(mic.openedStreams[0].getTracks()[0].readyState).toBe("ended");
});

function setup() {
  const mic = installSyntheticMicrophone();
  const interrupted = vi.fn();
  const engine = createAudioEngine({
    onCaptureData() {},
    onVolumeLevel() {},
    onInterruption: interrupted,
  });
  onTestFinished(() => engine.destroy());
  return { mic, engine, interrupted };
}

test.each(["stopCapture", "destroy"] as const)(
  "%s during getUserMedia ends late tracks without touching a replacement",
  async (end) => {
    const { mic, engine } = setup();
    await engine.initialize();
    const permission = mic.holdNextPermission();
    const opening = engine.startCapture();
    const duplicate = engine.startCapture();
    await permission.requested;
    await engine[end]();
    expect(mic.openedContexts.map((c) => c.state)).toEqual(["closed", "closed"]);
    if (end === "stopCapture") await engine.startCapture();
    permission.release();
    await Promise.all([opening, duplicate]);
    expect(permission.stream.getTracks().every((track) => track.readyState === "ended")).toBe(true);
    if (end === "stopCapture") {
      expect(mic.openedStreams).toHaveLength(2);
      expect(mic.openedStreams[1].getAudioTracks()[0].readyState).toBe("live");
      expect(mic.hasAudioProcessHandler()).toBe(true);
      await engine.stopCapture();
    }
    expect(mic.openedContexts.every((c) => c.state === "closed")).toBe(true);
  },
);

test("a graph construction error after permission releases the mic and both contexts", async () => {
  const { mic, engine } = setup();
  await engine.initialize();
  const failure = vi
    .spyOn(window.AudioContext.prototype, "createGain")
    .mockImplementationOnce(() => {
      throw new Error("graph failed");
    });
  onTestFinished(() => {
    failure.mockRestore();
  });
  await expect(engine.startCapture()).rejects.toThrow("graph failed");
  expect(mic.openedStreams[0].getAudioTracks()[0].readyState).toBe("ended");
  expect(mic.openedContexts.map((c) => c.state)).toEqual(["closed", "closed"]);
});

test("hangup closes an active worklet, then another call can start and lose its input device", async () => {
  const { mic, engine, interrupted } = setup();
  const connect = vi.spyOn(AudioWorkletNode.prototype, "connect");
  const disconnect = vi.spyOn(AudioWorkletNode.prototype, "disconnect");
  onTestFinished(() => {
    connect.mockRestore();
    disconnect.mockRestore();
  });
  await engine.initialize();
  await engine.startCapture();
  engine.streamPcm(new Uint8Array(48000), "audio/pcm;rate=24000");
  await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
  const start = performance.now();
  await engine.stopCapture();
  expect(performance.now() - start).toBeLessThan(1000);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(mic.hasAudioProcessHandler()).toBe(false);
  expect(mic.openedContexts.map((c) => c.state)).toEqual(["closed", "closed"]);
  await engine.initialize();
  await engine.startCapture();
  engine.streamPcm(new Uint8Array(48000), "audio/pcm;rate=24000");
  mic.endLatestTrack();
  expect(interrupted).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(mic.openedContexts.every((c) => c.state === "closed")).toBe(true));
  expect(mic.openedStreams.every((s) => s.getTracks().every((t) => t.readyState === "ended"))).toBe(
    true,
  );
});

test("standalone output closes on drain, decode failure and interruption", async () => {
  const { mic, engine } = setup();
  const pcm = {
    size: 480,
    type: "audio/pcm;rate=24000",
    arrayBuffer: async () => new ArrayBuffer(480),
  };
  await engine.play(pcm);
  await expect(engine.play({ ...pcm, type: "audio/wav" })).rejects.toThrow();
  const loading = Promise.withResolvers<ArrayBuffer>();
  const playback = engine.play({ ...pcm, arrayBuffer: () => loading.promise });
  engine.stop();
  expect(mic.openedContexts.at(-1)?.state).toBe("closed");
  loading.resolve(new ArrayBuffer(480));
  await expect(playback).rejects.toThrow("Playback stopped");
  await vi.waitFor(() =>
    expect(mic.openedContexts.map((c) => c.state)).toEqual(["closed", "closed", "closed"]),
  );
});
