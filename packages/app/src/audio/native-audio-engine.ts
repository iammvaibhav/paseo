import type {
  AudioCaptureStopOptions,
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { microphonePermissionDenied } from "./audio-engine-types";
import { createNativeEngineLease, type NativeEngineLease } from "./native-engine-lease";
import { createPlaybackQueue } from "./playback";
import { playPcm16, toNativePlaybackPcm } from "./pcm";

interface NativeSubscription {
  remove(): void;
}

interface MicrophonePermission {
  granted: boolean;
}

export interface TwoWayAudioStopOptions {
  signal?: AbortSignal;
}

/** The surface of `@getpaseo/expo-two-way-audio` the engine drives. */
export interface TwoWayAudioModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  /** Starts conversation capture. Resolves `true` once the device is open. */
  startRecording(): boolean | Promise<boolean>;
  /** Rejects when the device cannot be opened; a rejection that is an `AudioCaptureStartError` keeps its reason. */
  startDictation(): boolean | Promise<boolean>;
  /** Stops capture and drains in-flight frames unless `options?.signal` aborts. */
  stopRecording(options?: TwoWayAudioStopOptions): Promise<void>;
  releaseAudioSession(): void;
  playPCMData(data: Uint8Array): void;
  getMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  requestMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  addExpoTwoWayAudioEventListener(
    event: "onMicrophoneData",
    listener: (event: { data: Uint8Array }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onInputVolumeLevelData",
    listener: (event: { data: number }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onAudioInterruption",
    listener: (event: { data: string }) => void,
  ): NativeSubscription;
}

export interface NativeAudioEngineDeps {
  native: TwoWayAudioModule & Parameters<typeof playPcm16>[3];
  /** Plays encoded audio (wav, mp3, ...) through the platform player. */
  playEncodedAudio(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal,
    context: { isCaptureActive(): boolean },
  ): Promise<number>;
}

type CaptureState =
  | { kind: "idle" }
  | { kind: "active" }
  | { kind: "stopping"; abort: AbortController; done: Promise<void> };

function createAbortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

// Voice mode and dictation each create an engine, but the native module holds a single engine
// per app. Every JS engine on the same module shares one lease, so one engine's teardown
// cannot free the native engine another still uses (#4147).
const leases = new WeakMap<TwoWayAudioModule, NativeEngineLease>();

function leaseFor(native: TwoWayAudioModule): NativeEngineLease {
  let lease = leases.get(native);
  if (!lease) {
    lease = createNativeEngineLease(native);
    leases.set(native, lease);
  }
  return lease;
}

export function createNativeAudioEngine(
  deps: NativeAudioEngineDeps,
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  const { native } = deps;
  const lease = leaseFor(native);

  const refs: {
    initialized: boolean;
    capture: CaptureState;
    muted: boolean;
    destroyed: boolean;
    streamDrainAtMs: number;
  } = {
    initialized: false,
    capture: { kind: "idle" },
    muted: false,
    destroyed: false,
    streamDrainAtMs: 0,
  };

  const isCaptureActive = (): boolean => refs.capture.kind !== "idle";
  let captureGeneration = 0;
  let openingDevice: Promise<void> | null = null;

  const microphoneSubscription = native.addExpoTwoWayAudioEventListener(
    "onMicrophoneData",
    (event: { data: Uint8Array }) => {
      if (
        refs.destroyed ||
        refs.capture.kind === "idle" ||
        refs.muted ||
        (refs.capture.kind === "stopping" && refs.capture.abort.signal.aborted)
      ) {
        return;
      }
      callbacks.onCaptureData(event.data);
    },
  );
  const volumeSubscription = native.addExpoTwoWayAudioEventListener(
    "onInputVolumeLevelData",
    (event: { data: number }) => {
      if (refs.destroyed || refs.capture.kind !== "active") {
        return;
      }
      const level = refs.muted ? 0 : event.data;
      callbacks.onVolumeLevel(level);
    },
  );
  const interruptionSubscription = native.addExpoTwoWayAudioEventListener(
    "onAudioInterruption",
    (event: { data: string }) => {
      if (refs.destroyed) {
        return;
      }
      if (event.data === "capture_paused" || event.data === "capture_resumed") {
        if (refs.capture.kind === "active") {
          callbacks.onCaptureAvailabilityChange?.(event.data === "capture_resumed");
        }
        return;
      }
      if (event.data !== "blocked") {
        return;
      }
      captureGeneration += 1;
      const wasCaptureActive = refs.capture.kind === "active";
      if (refs.capture.kind === "stopping") {
        refs.capture.abort.abort();
      }
      refs.capture = { kind: "idle" };
      refs.muted = false;
      callbacks.onVolumeLevel(0);
      if (wasCaptureActive) {
        callbacks.onInterruption?.();
      }
    },
  );

  let initializing: Promise<void> | null = null;
  async function ensureInitialized(): Promise<void> {
    if (refs.destroyed) {
      throw new Error("Audio engine destroyed");
    }
    if (refs.initialized) {
      return;
    }
    initializing ??= (async () => {
      try {
        await lease.acquire();
        if (refs.destroyed) {
          releaseNativeEngine();
          throw new Error("Audio engine destroyed");
        }
        refs.initialized = true;
      } finally {
        initializing = null;
      }
    })();
    await initializing;
  }

  /**
   * Release the OS audio session as soon as we are neither capturing nor playing.
   * Holding it keeps the user's background music paused — on iOS the non-mixing
   * `.playAndRecord` category survives backgrounding and is re-asserted on every
   * foreground, so an unreleased session means their music never comes back.
   */
  function releaseSessionIfIdle(): void {
    if (!refs.initialized || refs.destroyed) {
      return;
    }
    if (isCaptureActive() || playback.isPlaying()) {
      return;
    }
    // The wrapper no-ops on binaries whose native module predates this function.
    native.releaseAudioSession();
  }

  async function ensureMicrophonePermission(): Promise<void> {
    const permission = await native.getMicrophonePermissionsAsync().catch(() => null);
    if (permission?.granted) return;

    let cause: unknown;
    try {
      if ((await native.requestMicrophonePermissionsAsync()).granted) return;
    } catch (error) {
      cause = error;
    }
    throw microphonePermissionDenied(cause);
  }

  function releaseNativeEngine(): void {
    try {
      // Native keeps the session active while any wrapper is capturing or playing.
      native.releaseAudioSession();
    } finally {
      lease.release();
    }
  }

  async function playAudio(audio: AudioPlaybackSource, signal: AbortSignal): Promise<number> {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (signal.aborted) throw new Error("Playback stopped");
    if (audio.type.startsWith("audio/pcm")) {
      await ensureInitialized();
      if (signal.aborted) throw new Error("Playback stopped");
      return playPcm16(bytes, audio.type, signal, native);
    }
    return deps.playEncodedAudio(bytes, audio.type, signal, {
      isCaptureActive,
    });
  }
  const playback = createPlaybackQueue(playAudio, releaseSessionIfIdle);

  function stopStream(): void {
    // The wall clock advances through sleep and interruptions; the device clock may not.
    const wasStreaming = refs.streamDrainAtMs !== 0;
    refs.streamDrainAtMs = 0;
    if (!wasStreaming) {
      return;
    }
    native.stopPlayback();
    releaseSessionIfIdle();
  }

  return {
    async initialize() {
      await ensureInitialized();
    },

    async destroy() {
      if (refs.destroyed) {
        return;
      }
      refs.destroyed = true;
      captureGeneration += 1;
      try {
        playback.destroy();
        stopStream();
        if (refs.capture.kind === "stopping") {
          refs.capture.abort.abort();
          await refs.capture.done;
        } else if (refs.capture.kind === "active") {
          refs.capture = { kind: "idle" };
          await native.stopRecording({ signal: createAbortedSignal() });
        }
        refs.muted = false;
        callbacks.onVolumeLevel(0);
      } finally {
        microphoneSubscription.remove();
        volumeSubscription.remove();
        interruptionSubscription.remove();
        if (refs.initialized) {
          refs.initialized = false;
          releaseNativeEngine();
        }
      }
    },

    async startCapture() {
      const generation = captureGeneration;
      function assertCurrent(): void {
        if (refs.destroyed) throw new Error("Audio engine destroyed");
        if (generation !== captureGeneration) throw new Error("Microphone capture cancelled");
      }

      assertCurrent();
      while (refs.capture.kind === "stopping") {
        await refs.capture.done;
        assertCurrent();
      }
      if (refs.capture.kind === "active") return;

      try {
        await ensureMicrophonePermission();
        assertCurrent();
        await ensureInitialized();
        assertCurrent();
        // Serialize only the actual device operation, never a permission prompt. A cancelled
        // open must give back the singleton before its successor starts using it.
        const previous = openingDevice;
        const opening = (async () => {
          if (previous) {
            await previous.catch(() => undefined);
            assertCurrent();
          }
          if (refs.capture.kind !== "idle") return;
          const recording = await (options?.captureMode === "dictation"
            ? native.startDictation()
            : native.startRecording());
          if (generation !== captureGeneration && recording) {
            console.warn("[VoiceEngine] Closing microphone opened after capture ended");
            await native.stopRecording({ signal: createAbortedSignal() });
          }
          assertCurrent();
          if (!recording) throw new Error("Microphone capture could not start.");
          refs.capture = { kind: "active" };
        })();
        openingDevice = opening;
        try {
          await opening;
        } finally {
          if (openingDevice === opening) openingDevice = null;
        }
      } catch (error) {
        releaseSessionIfIdle();
        throw error;
      }
    },

    async stopCapture(stopOptions?: AudioCaptureStopOptions) {
      captureGeneration += 1;
      const discard = stopOptions?.discard ?? false;
      if (refs.capture.kind === "stopping") {
        if (discard) {
          refs.capture.abort.abort();
        }
        await refs.capture.done;
        return;
      }
      if (refs.capture.kind !== "active") {
        refs.muted = false;
        callbacks.onVolumeLevel(0);
        callbacks.onCaptureAvailabilityChange?.(true);
        releaseSessionIfIdle();
        return;
      }

      const stopAbort = new AbortController();
      if (discard) {
        stopAbort.abort();
      }

      let finishStopping!: () => void;
      const done = new Promise<void>((resolve) => {
        finishStopping = resolve;
      });
      const stoppingState: CaptureState = { kind: "stopping", abort: stopAbort, done };
      // Publish the complete stopping state (controller + completion promise) before invoking
      // any external callbacks so a reentrant stopCapture/startCapture/destroy sees it atomically.
      refs.capture = stoppingState;

      try {
        callbacks.onVolumeLevel(0);
        callbacks.onCaptureAvailabilityChange?.(true);
        await native.stopRecording({ signal: stopAbort.signal });
      } finally {
        if (refs.capture === stoppingState) {
          refs.capture = { kind: "idle" };
        }
        refs.muted = false;
        releaseSessionIfIdle();
        finishStopping();
      }
    },

    toggleMute() {
      refs.muted = !refs.muted;
      if (refs.muted) {
        callbacks.onVolumeLevel(0);
      }
      return refs.muted;
    },

    isMuted() {
      return refs.muted;
    },

    play: playback.play,
    stop: playback.stop,
    clearQueue: playback.clearQueue,
    isPlaying: playback.isPlaying,

    // The native player queues every buffer it is handed, so streamed audio is fed straight
    // through; only the drain time is tracked here.
    streamPcm(pcm, mimeType) {
      if (refs.destroyed || !refs.initialized) {
        throw new Error("Audio engine is not initialized");
      }
      const { pcm: nativePcm, durationMs } = toNativePlaybackPcm(pcm, mimeType);
      if (nativePcm.length === 0) {
        return Math.max(0, refs.streamDrainAtMs - Date.now());
      }
      const now = Date.now();
      native.resumePlayback();
      native.playPCMData(nativePcm);
      refs.streamDrainAtMs = Math.max(now, refs.streamDrainAtMs) + durationMs;
      return refs.streamDrainAtMs - now;
    },
    stopStream,
    describe: () => ({ capturing: refs.capture.kind === "active" }),
  };
}
