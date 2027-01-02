import { expect, test, vi } from "vitest";
import { fakeTwoWayAudio } from "@/test-utils/fake-native-audio";
import type { AudioEngineCallbacks } from "./audio-engine-types";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "./native-audio-engine";

const recordingCallbacks: AudioEngineCallbacks = {
  onCaptureData() {},
  onVolumeLevel() {},
};

function deps(native: NativeAudioEngineDeps["native"]): NativeAudioEngineDeps {
  return {
    native,
    playEncodedAudio: async () => 0,
  };
}

// Issue #4147: on iPhone, voice mode failed with "Android audio focus is unavailable"
// after the dictation engine was destroyed.
test("voice capture starts after the dictation engine is destroyed", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.initialize();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.startCapture();
  await dictationEngine.stopCapture();
  await dictationEngine.destroy();

  await expect(voiceEngine.startCapture()).resolves.toBeUndefined();
});

test("destroying dictation while voice is capturing keeps the native engine", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.startCapture();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.initialize();
  await dictationEngine.destroy();

  expect(fake.hasEngine()).toBe(true);
  expect(fake.calls.tearDown).toBe(0);
});

// Review on #9051: with voice holding the engine, destroying an active dictation engine must
// still hand back the idle OS audio session so background music resumes (#2866).
test("destroying active dictation releases the idle audio session while voice keeps the engine", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.initialize();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.startCapture();
  await dictationEngine.destroy();

  expect(fake.hasEngine()).toBe(true);
  expect(fake.sessionActive()).toBe(false);
});

test("destroying dictation does not release the session while voice is recording", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.startCapture();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.initialize();
  await dictationEngine.destroy();

  expect(fake.sessionActive()).toBe(true);
});

test("destroying the last engine tears the native engine down", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await voiceEngine.initialize();
  await dictationEngine.initialize();

  await dictationEngine.destroy();
  await voiceEngine.destroy();

  expect(fake.calls.tearDown).toBe(1);
  expect(fake.hasEngine()).toBe(false);
});

test("an engine destroyed while initializing does not keep the native engine", async () => {
  const fake = fakeTwoWayAudio();
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);

  const initializing = expect(engine.initialize()).rejects.toThrow("Audio engine destroyed");
  await engine.destroy();
  await initializing;

  expect(fake.hasEngine()).toBe(false);
});

test("a failed native recording start rejects with a platform-neutral error", async () => {
  const fake = fakeTwoWayAudio({ captureAvailable: false });
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });

  await expect(engine.startCapture()).rejects.toThrow(/^Microphone capture could not start\.$/);
  await engine.destroy();
});

test("a failed native permission request retains the permission reason and original error", async () => {
  const permissionRequestError = new Error("The current activity is not available.");
  const fake = fakeTwoWayAudio({ permissionRequestError });
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });

  await expect(engine.startCapture()).rejects.toMatchObject({
    reason: "permissionDenied",
    cause: permissionRequestError,
  });
  expect(fake.hasEngine()).toBe(false);
  await engine.destroy();
});

// Live voice streams the model's 24 kHz audio into the native player, which queues every
// buffer, so chunks are fed straight through and only the drain time is tracked.
function streamingNative() {
  const fake = fakeTwoWayAudio();
  const played: Uint8Array[] = [];
  let stops = 0;
  const native: NativeAudioEngineDeps["native"] = {
    ...fake.native,
    playPCMData(data: Uint8Array) {
      played.push(data);
    },
    stopPlayback() {
      stops += 1;
    },
  };
  return { native, played, stops: () => stops };
}

test("streamed PCM is resampled to the native rate, queued at once, and reports the drain time", async () => {
  const { native, played } = streamingNative();
  const engine = createNativeAudioEngine(deps(native), recordingCallbacks);
  await engine.initialize();

  // 0.3 s of 24 kHz PCM16 is 0.3 s of 16 kHz PCM16.
  const first = engine.streamPcm(new Uint8Array(24000 * 0.3 * 2), "audio/pcm;rate=24000;bits=16");
  const second = engine.streamPcm(new Uint8Array(24000 * 0.3 * 2), "audio/pcm;rate=24000;bits=16");

  expect(played.map((chunk) => chunk.length)).toEqual([9600, 9600]);
  expect(first).toBeCloseTo(300, -1);
  expect(second).toBeCloseTo(600, -1);
  await engine.destroy();
});

test("stopping the stream stops native playback only while streamed audio is queued", async () => {
  const { native, stops } = streamingNative();
  const engine = createNativeAudioEngine(deps(native), recordingCallbacks);
  await engine.initialize();

  engine.stopStream();
  expect(stops()).toBe(0);

  engine.streamPcm(new Uint8Array(24000 * 2), "audio/pcm;rate=24000;bits=16");
  engine.stopStream();
  expect(stops()).toBe(1);

  engine.stopStream();
  expect(stops()).toBe(1);
  await engine.destroy();
});

test("streaming before the native engine is initialized fails instead of dropping audio", () => {
  const { native } = streamingNative();
  const engine = createNativeAudioEngine(deps(native), recordingCallbacks);

  expect(() => engine.streamPcm(new Uint8Array(4), "audio/pcm;rate=24000;bits=16")).toThrow(
    /not initialized/,
  );
});

test("delivers in-flight microphone frames during non-discard stopCapture while suppressing volume", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const volumes: number[] = [];
  const engine = createNativeAudioEngine(
    deps(fake.native),
    {
      onCaptureData: (pcm) => chunks.push(pcm),
      onVolumeLevel: (level) => volumes.push(level),
    },
    { captureMode: "dictation" },
  );

  await engine.startCapture();
  fake.emitVolume(0.7);

  let stopSettled = false;
  const stopBegins = fake.nextStopBegins();
  const stopping = (async () => {
    await engine.stopCapture();
    stopSettled = true;
  })();
  await stopBegins;

  expect(volumes.at(-1)).toBe(0);
  // In-flight drain frames MUST still reach onCaptureData while stopCapture is draining,
  // whereas late volume events must be suppressed.
  fake.emitVolume(0.9);
  fake.emitChunk(new Uint8Array([0x11, 0x22, 0x33, 0x44]));
  expect(volumes.at(-1)).toBe(0);
  expect(chunks.map((chunk) => Array.from(chunk))).toEqual([[0x11, 0x22, 0x33, 0x44]]);
  expect(stopSettled).toBe(false);

  fake.finishStop();
  await stopping;
  expect(stopSettled).toBe(true);
  expect(fake.sessionActive()).toBe(false);

  // Post-stop frames must be ignored.
  fake.emitChunk(new Uint8Array([0x55, 0x66]));
  expect(chunks).toHaveLength(1);
  await engine.destroy();
});

test("stopCapture({ discard: true }) drops frames synchronously before stop settles and aborts an in-flight stop drain", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(
    deps(fake.native),
    {
      onCaptureData: (pcm) => chunks.push(pcm),
      onVolumeLevel() {},
    },
    { captureMode: "dictation" },
  );

  // Mid-drain discard: abort the held stop and emit a chunk synchronously BEFORE awaiting cleanup
  // so capture is still in the stopping state with its AbortSignal aborted.
  await engine.startCapture();
  const stopBegins = fake.nextStopBegins();
  const drainingStop = engine.stopCapture();
  await stopBegins;

  const midDiscardStop = engine.stopCapture({ discard: true });
  fake.emitChunk(new Uint8Array([0xaa, 0xbb]));
  await Promise.all([midDiscardStop, drainingStop]);

  expect(chunks).toEqual([]);
  expect(fake.isRecording()).toBe(false);
  expect(fake.sessionActive()).toBe(false);

  // Direct discard: emit a chunk synchronously BEFORE awaiting stopCapture({ discard: true })
  // while stopRecording is still settling asynchronously.
  await engine.startCapture();
  const directDiscardStop = engine.stopCapture({ discard: true });
  fake.emitChunk(new Uint8Array([0xcc, 0xdd]));
  await directDiscardStop;

  expect(chunks).toEqual([]);
  expect(fake.isRecording()).toBe(false);
  await engine.destroy();
});

test("reentrant stopCapture from onVolumeLevel(0) awaits the same in-flight stop instead of returning early", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  let reentrantStop: Promise<void> | null = null;
  let reentrantSettled = false;
  let engine!: ReturnType<typeof createNativeAudioEngine>;

  engine = createNativeAudioEngine(
    deps(fake.native),
    {
      onCaptureData() {},
      onVolumeLevel(level) {
        if (level === 0 && !reentrantStop) {
          reentrantStop = (async () => {
            await engine.stopCapture();
            reentrantSettled = true;
          })();
        }
      },
    },
    { captureMode: "dictation" },
  );

  await engine.startCapture();
  const stopBegins = fake.nextStopBegins();
  const primaryStop = engine.stopCapture();
  await stopBegins;
  expect(reentrantStop).not.toBeNull();
  // Drain microtasks across a macrotask boundary while the stop gate is still held so an early
  // return (e.g. awaiting a null promise) would have already flipped reentrantSettled to true.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(reentrantSettled).toBe(false);

  fake.finishStop();
  await Promise.all([primaryStop, reentrantStop]);
  expect(reentrantSettled).toBe(true);
  await engine.destroy();
});

test("startCapture serializes behind an in-flight stopCapture without clobbering muted or active state", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(
    deps(fake.native),
    {
      onCaptureData: (pcm) => chunks.push(pcm),
      onVolumeLevel() {},
    },
    { captureMode: "conversation" },
  );

  await engine.startCapture();
  const stopBegins = fake.nextStopBegins();
  const stopping = engine.stopCapture();
  await stopBegins;

  // Direct caller (e.g. voice-runtime) calls startCapture while stopCapture is still draining.
  const starting = engine.startCapture();
  await Promise.resolve();
  expect(fake.log).toEqual(["start:begin", "start:end", "stop:begin"]);

  fake.finishStop();
  await Promise.all([stopping, starting]);

  expect(fake.log).toEqual([
    "start:begin",
    "start:end",
    "stop:begin",
    "stop",
    "start:begin",
    "start:end",
  ]);
  expect(fake.isRecording()).toBe(true);
  engine.toggleMute();
  expect(engine.isMuted()).toBe(true);
  fake.emitChunk(new Uint8Array([0x01, 0x02]));
  expect(chunks).toEqual([]);

  engine.toggleMute();
  fake.emitChunk(new Uint8Array([0x03, 0x04]));
  expect(chunks.map((chunk) => Array.from(chunk))).toEqual([[0x03, 0x04]]);

  await engine.destroy();
});

test("playEncodedAudio treats stopping state as capture-active until drain finishes", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const observedCaptureActive: boolean[] = [];
  const engine = createNativeAudioEngine(
    {
      native: fake.native,
      playEncodedAudio: async (_bytes, _mime, _signal, context) => {
        observedCaptureActive.push(context.isCaptureActive());
        return 0;
      },
    },
    recordingCallbacks,
    { captureMode: "dictation" },
  );

  await engine.startCapture();
  const stopBegins = fake.nextStopBegins();
  const stopping = engine.stopCapture();
  await stopBegins;

  const wavSource = {
    arrayBuffer: async () => new ArrayBuffer(4),
    size: 4,
    type: "audio/wav",
  };
  await engine.play(wavSource);
  expect(observedCaptureActive).toEqual([true]);

  fake.finishStop();
  await stopping;

  await engine.play(wavSource);
  expect(observedCaptureActive).toEqual([true, false]);
  await engine.destroy();
});

test("destroy racing an in-flight stopCapture aborts drain, never hangs, and releases listeners and lease", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(
    deps(fake.native),
    {
      onCaptureData: (pcm) => chunks.push(pcm),
      onVolumeLevel() {},
    },
    { captureMode: "dictation" },
  );

  await engine.startCapture();
  const stopBegins = fake.nextStopBegins();
  const stopping = engine.stopCapture();
  await stopBegins;

  await engine.destroy();
  await stopping;

  expect(fake.isRecording()).toBe(false);
  expect(fake.listenerCount()).toBe(0);
  expect(fake.calls.tearDown).toBe(1);
  expect(fake.hasEngine()).toBe(false);
  fake.emitChunk(new Uint8Array([0x77, 0x88]));
  expect(chunks).toEqual([]);
});

test("stop during a native device open releases late recording before the next start", async () => {
  const fake = fakeTwoWayAudio({ holdStart: true });
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  const began = fake.nextStartBegins();
  const first = expect(engine.startCapture()).rejects.toThrow("cancelled");
  await began;
  await engine.stopCapture();
  const next = fake.nextStartBegins();
  const restart = engine.startCapture();
  fake.finishStart();
  await first;
  await next;
  expect(fake.isRecording()).toBe(false);
  expect(fake.sessionActive()).toBe(false);
  fake.finishStart();
  await restart;
  expect(fake.isRecording()).toBe(true);
  await engine.destroy();
});

test("a hangup after sleep stops native buffers even past the estimated drain time", async () => {
  const { native, stops } = streamingNative();
  const engine = createNativeAudioEngine(deps(native), recordingCallbacks);
  await engine.initialize();
  engine.streamPcm(new Uint8Array(48000), "audio/pcm;rate=24000");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
  try {
    engine.stopStream();
    expect(stops()).toBe(1);
  } finally {
    clock.mockRestore();
    await engine.destroy();
  }
});

test("destroy racing an in-flight startCapture does not hang and releases listeners and lease", async () => {
  const fake = fakeTwoWayAudio({ holdStart: true, holdStop: true });
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });

  const startBegins = fake.nextStartBegins();
  const starting = engine.startCapture();
  await startBegins;

  await engine.destroy();
  fake.finishStart();

  await expect(starting).rejects.toThrow("Audio engine destroyed");
  expect(fake.isRecording()).toBe(false);
  expect(fake.listenerCount()).toBe(0);
  expect(fake.hasEngine()).toBe(false);
});
