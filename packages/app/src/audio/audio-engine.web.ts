import { parsePcmSampleRate, resampleToPcm16 } from "./pcm";
import { isElectronRuntime } from "@/desktop/host";
import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { createPlaybackQueue } from "./playback";
import { createPcmStreamPlayer, type PcmStreamPlayer } from "./pcm-stream-player.web";

// Streamed voice audio (Gemini Live) is 24 kHz. The playback context runs at that rate, so the
// stream worklet plays it sample for sample and the browser resamples once, to the device.
const STREAM_SAMPLE_RATE = 24000;

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") {
    return null;
  }
  const browserWindow = window as typeof window & {
    webkitAudioContext?: typeof AudioContext;
  };
  return browserWindow.AudioContext ?? browserWindow.webkitAudioContext ?? null;
}

function pcm16LeToAudioBuffer(
  context: AudioContext,
  bytes: Uint8Array,
  sampleRate: number,
): AudioBuffer {
  const sampleCount = Math.floor(bytes.length / 2);
  const audioBuffer = context.createBuffer(1, sampleCount, sampleRate);
  const channel = audioBuffer.getChannelData(0);
  for (let i = 0; i < sampleCount; i += 1) {
    const lo = bytes[i * 2];
    const hi = bytes[i * 2 + 1];
    let value = (hi << 8) | lo;
    if (value & 0x8000) {
      value -= 0x10000;
    }
    channel[i] = value / 0x8000;
  }
  return audioBuffer;
}

async function decodeAudioData(context: AudioContext, buffer: ArrayBuffer): Promise<AudioBuffer> {
  const maybePromise = context.decodeAudioData(buffer.slice(0));
  if (maybePromise && typeof maybePromise.then === "function") {
    return maybePromise;
  }
  return await new Promise<AudioBuffer>((resolve, reject) => {
    context.decodeAudioData(buffer.slice(0), resolve, reject);
  });
}

export function createAudioEngine(
  callbacks: AudioEngineCallbacks,
  _options?: AudioEngineOptions,
): AudioEngine {
  const refs: {
    playbackContext: AudioContext | null;
    captureContext: AudioContext | null;
    stream: MediaStream | null;
    source: MediaStreamAudioSourceNode | null;
    processor: ScriptProcessorNode | null;
    gain: GainNode | null;
    opening: Promise<void> | null;
    destroyed: boolean;
    muted: boolean;
    streamPlayer: PcmStreamPlayer | null;
  } = {
    playbackContext: null,
    captureContext: null,
    stream: null,
    source: null,
    processor: null,
    gain: null,
    opening: null,
    destroyed: false,
    muted: false,
    streamPlayer: null,
  };

  function playbackContextNow(): AudioContext {
    if (refs.destroyed) throw new Error("Audio engine destroyed");
    if (!refs.playbackContext) {
      const AudioContextCtor = getAudioContextCtor();
      if (!AudioContextCtor) throw new Error("AudioContext unavailable");
      refs.playbackContext = new AudioContextCtor({ sampleRate: STREAM_SAMPLE_RATE });
    }
    return refs.playbackContext;
  }

  async function ensurePlaybackContext(context: AudioContext): Promise<AudioContext> {
    if (context.state === "suspended") {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          context.resume(),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Audio playback requires a user interaction")),
              2000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    return context;
  }

  function closeContext(context: AudioContext | null): Promise<void> {
    if (!context || context.state === "closed") return Promise.resolve();
    return context
      .close()
      .catch((error) => console.warn("[VoiceEngine] Audio close failed", error));
  }

  function closeOutput(): Promise<void> {
    const context = refs.playbackContext;
    refs.playbackContext = null;
    refs.streamPlayer?.close();
    refs.streamPlayer = null;
    return closeContext(context);
  }

  async function playAudio(audio: AudioPlaybackSource, signal: AbortSignal): Promise<number> {
    const context = await ensurePlaybackContext(playbackContextNow());
    if (signal.aborted) throw new Error("Playback stopped");
    const arrayBuffer = await audio.arrayBuffer();
    if (signal.aborted) throw new Error("Playback stopped");
    const type = (audio.type || "").toLowerCase();
    const audioBuffer = type.startsWith("audio/pcm")
      ? pcm16LeToAudioBuffer(
          context,
          new Uint8Array(arrayBuffer),
          parsePcmSampleRate(type) ?? 24000,
        )
      : await decodeAudioData(context, arrayBuffer);

    if (signal.aborted) throw new Error("Playback stopped");
    const durationSec = audioBuffer.duration;
    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(context.destination);

    return await new Promise<number>((resolve, reject) => {
      const abort = () => {
        source.stop();
        source.disconnect();
        reject(new Error("Playback stopped"));
      };
      signal.addEventListener("abort", abort, { once: true });
      source.addEventListener(
        "ended",
        () => {
          signal.removeEventListener("abort", abort);
          source.disconnect();
          resolve(durationSec);
        },
        { once: true },
      );
      try {
        source.start();
      } catch (error) {
        signal.removeEventListener("abort", abort);
        source.disconnect();
        reject(error);
      }
    });
  }

  // Standalone playback (plugins, settings, read-aloud) has no call to release its output.
  const playback = createPlaybackQueue(playAudio, () => {
    if (!refs.captureContext && !refs.streamPlayer) void closeOutput();
  });

  function stopStream(): void {
    if (!refs.captureContext && !playback.isPlaying()) void closeOutput();
    else refs.streamPlayer?.flush();
  }

  function streamPcm(pcm: Uint8Array, mimeType: string): number {
    const sampleRate = parsePcmSampleRate(mimeType) ?? STREAM_SAMPLE_RATE;
    if (sampleRate !== STREAM_SAMPLE_RATE) {
      throw new Error(`Streamed audio must be ${STREAM_SAMPLE_RATE} Hz, got ${sampleRate} Hz`);
    }
    const context = playbackContextNow();
    if (context.state === "suspended") {
      void context.resume().catch(() => undefined);
    }
    refs.streamPlayer ??= createPcmStreamPlayer(context);
    return refs.streamPlayer.push(pcm);
  }

  function stopTracks(stream: MediaStream): void {
    for (const track of stream.getTracks()) {
      track.removeEventListener("ended", interrupted);
      try {
        track.stop();
      } catch (error) {
        console.warn("[VoiceEngine] Microphone track stop failed", error);
      }
    }
  }

  function interrupted(): void {
    void stopCapture();
    callbacks.onInterruption?.();
  }

  async function stopCapture(): Promise<void> {
    // Detach ownership before yielding: a fast restart must get entirely new contexts.
    const context = refs.captureContext;
    refs.captureContext = null;
    refs.opening = null;
    if (refs.stream) stopTracks(refs.stream);
    refs.stream = null;
    if (refs.processor) refs.processor.onaudioprocess = null;
    for (const node of [refs.processor, refs.source, refs.gain]) {
      try {
        node?.disconnect();
      } catch (error) {
        console.warn("[VoiceEngine] Audio node disconnect failed", error);
      }
    }
    refs.source = null;
    refs.processor = null;
    refs.gain = null;
    refs.muted = false;
    playback.clearQueue();
    playback.stop();
    const closed = Promise.all([closeContext(context), closeOutput()]);
    callbacks.onVolumeLevel(0);
    await closed;
  }

  async function openCapture(): Promise<void> {
    const missingNavigator =
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function";
    const secureContext =
      typeof window !== "undefined" && typeof window.isSecureContext === "boolean"
        ? window.isSecureContext
        : true;
    const currentOrigin =
      typeof window !== "undefined" && window.location ? window.location.origin : "unknown";
    const isDesktopApp = isElectronRuntime();

    if (missingNavigator) {
      throw new Error("Microphone capture is not supported in this environment");
    }
    if (!secureContext && !isDesktopApp) {
      throw new Error(
        `Microphone access requires HTTPS or localhost. Current origin: ${currentOrigin}`,
      );
    }

    const AudioContextCtor = getAudioContextCtor();
    if (!AudioContextCtor) throw new Error("AudioContext unavailable");
    const context = new AudioContextCtor();
    refs.captureContext = context;
    try {
      if (context.state === "suspended") await context.resume();
      if (refs.captureContext !== context) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          noiseSuppression: true,
          echoCancellation: true,
          autoGainControl: true,
        },
      });
      // getUserMedia cannot be cancelled. Even constructing the source can throw on a
      // closed context, so take responsibility for every track before touching the graph.
      if (refs.captureContext !== context) {
        console.warn("[VoiceEngine] Closing microphone granted after capture ended");
        stopTracks(stream);
        return;
      }
      refs.stream = stream;
      for (const track of stream.getAudioTracks()) {
        track.addEventListener("ended", interrupted);
      }
      refs.source = context.createMediaStreamSource(stream);
      refs.processor = context.createScriptProcessor(4096, 1, 1);
      refs.gain = context.createGain();
      const { source, processor, gain } = refs;
      gain.gain.value = 0;

      processor.onaudioprocess = (event) => {
        if (refs.captureContext !== context) {
          return;
        }

        const input = event.inputBuffer.getChannelData(0);
        let sumSquares = 0;
        for (let i = 0; i < input.length; i += 1) {
          const sample = input[i];
          sumSquares += sample * sample;
        }
        const rms = Math.sqrt(sumSquares / Math.max(1, input.length));
        const normalized = Math.min(1, Math.max(0, rms * 2));
        callbacks.onVolumeLevel(normalized);

        if (refs.muted) {
          return;
        }

        const pcm = resampleToPcm16(input, context.sampleRate, 16000);
        callbacks.onCaptureData(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      };

      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);
    } catch (error) {
      if (refs.captureContext !== context) return;
      await stopCapture();
      throw error;
    }
  }

  return {
    async initialize() {
      const context = playbackContextNow();
      try {
        await ensurePlaybackContext(context);
      } catch (error) {
        if (refs.playbackContext === context) await closeOutput();
        throw error;
      }
    },

    async destroy() {
      refs.destroyed = true;
      playback.destroy();
      await stopCapture();
    },

    startCapture() {
      if (refs.destroyed) return Promise.reject(new Error("Audio engine destroyed"));
      if (refs.opening) return refs.opening;
      if (refs.stream) return Promise.resolve();
      const opening = openCapture().finally(() => {
        if (refs.opening === opening) refs.opening = null;
      });
      refs.opening = opening;
      return opening;
    },

    stopCapture,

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
    stop() {
      if (!playback.isPlaying()) return;
      playback.stop();
      if (!refs.captureContext && !refs.streamPlayer) void closeOutput();
    },
    clearQueue: playback.clearQueue,
    isPlaying: playback.isPlaying,
    streamPcm,
    stopStream,

    describe() {
      const track = refs.stream?.getAudioTracks()[0];
      const settings = track?.getSettings();
      return {
        output: refs.playbackContext?.state,
        outputClockMs: refs.playbackContext ? refs.playbackContext.currentTime * 1000 : undefined,
        capturing: refs.stream !== null,
        microphone: track?.label,
        microphoneState: track?.muted ? "muted by the system" : track?.readyState,
        echoCancellation: settings && Boolean(settings.echoCancellation),
      };
    },
  };
}
