import fs from "node:fs";
import path from "node:path";

// What the checks of live voice share: a synthetic microphone that speaks TTS clips into the web
// app, and a recorder of everything the app plays.

export const CLIPS_DIR =
  process.env.LIVE_VOICE_CLIPS_DIR ??
  path.join(process.env.HOME ?? "", ".cache", "paseo-verify", "live-voice");

function readWavPcm16(file) {
  const buf = fs.readFileSync(file);
  const rate = buf.readUInt32LE(24);
  const dataIdx = buf.indexOf("data");
  const size = buf.readUInt32LE(dataIdx + 4);
  return { rate, pcm: buf.subarray(dataIdx + 8, dataIdx + 8 + size) };
}

export async function pollUntil(fn, { timeoutMs, intervalMs = 500, description }) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${description}`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function daemonLogRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Non-JSON log line; ignore.
    }
  }
  return records;
}

export function voiceRows(items, type) {
  return items.filter((item) => item.type === type && item.voiceMirrorKind);
}

export async function say(ctx, clip) {
  const { rate, pcm } = readWavPcm16(path.join(CLIPS_DIR, clip));
  const seconds = await ctx.page.evaluate(
    ({ base64, sampleRate }) => window.__liveVoiceTest.say(base64, sampleRate),
    { base64: pcm.toString("base64"), sampleRate: rate },
  );
  // Let the clip play out, plus a beat of silence for Gemini's end-of-speech detection.
  await new Promise((resolve) => setTimeout(resolve, Math.ceil(seconds * 1000) + 1500));
  return seconds;
}

/** Synthetic mic + playback recorder, installed before the app loads. */
export function installSyntheticMic() {
  const recorder = { ctx: null, dest: null, nextAt: 0, streamEnd: 0, inputs: [], outputs: [] };
  const ensure = () => {
    if (!recorder.ctx) {
      recorder.ctx = new AudioContext({ sampleRate: 48000 });
      recorder.dest = recorder.ctx.createMediaStreamDestination();
    }
    return recorder.ctx;
  };
  const mediaDevices = navigator.mediaDevices;
  const originalGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
  mediaDevices.getUserMedia = async (constraints) => {
    if (constraints && constraints.audio) {
      const ctx = ensure();
      await ctx.resume().catch(() => undefined);
      return recorder.dest.stream;
    }
    return originalGetUserMedia(constraints);
  };
  // The app streams the voice model's audio into one AudioWorklet ("paseo-pcm-stream") as
  // PCM16 ArrayBuffers; record each one as it is queued.
  const OriginalWorkletNode = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends OriginalWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== "paseo-pcm-stream") return;
      const port = this.port;
      const post = port.postMessage.bind(port);
      port.postMessage = (message, transfer) => {
        try {
          if (message instanceof ArrayBuffer) {
            const pcm = new Int16Array(message.slice(0));
            const start = Math.max(Date.now(), recorder.streamEnd);
            recorder.streamEnd = start + (pcm.length / context.sampleRate) * 1000;
            recorder.outputs.push({ wall: start, rate: context.sampleRate, pcm });
          } else if (message === "flush") {
            recorder.streamEnd = Date.now();
          }
        } catch {
          // Recording is best effort; playback must never break.
        }
        return post(message, transfer);
      };
    }
  };
  const encode = (int16) => {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  };
  window.__liveVoiceTest = {
    async say(base64, sampleRate) {
      const ctx = ensure();
      await ctx.resume().catch(() => undefined);
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
      const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i += 1) channel[i] = pcm[i] / 0x8000;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(recorder.dest);
      const at = Math.max(ctx.currentTime + 0.05, recorder.nextAt);
      source.start(at);
      recorder.nextAt = at + buffer.duration;
      recorder.inputs.push({
        wall: Date.now() + (at - ctx.currentTime) * 1000,
        rate: sampleRate,
        pcm,
      });
      return buffer.duration;
    },
    dump() {
      const pack = (list) =>
        list.map((clip) => ({ wall: clip.wall, rate: clip.rate, pcm: encode(clip.pcm) }));
      return { inputs: pack(recorder.inputs), outputs: pack(recorder.outputs) };
    },
    playedSeconds() {
      return recorder.outputs.reduce((sum, clip) => sum + clip.pcm.length / clip.rate, 0);
    },
  };
}
