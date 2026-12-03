import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAudioEngine } from "./audio-engine.web";

// A scriptable AudioContext: time only moves when the test says so, and every buffer source
// records when it was scheduled and whether it was stopped.
class FakeSource {
  buffer: { duration: number; length: number } | null = null;
  private endedListener: (() => void) | null = null;
  startedAt: number | null = null;
  stopped = false;
  disconnected = false;
  connect() {}
  disconnect() {
    this.disconnected = true;
  }
  start(when: number) {
    this.startedAt = when;
  }
  stop() {
    this.stopped = true;
  }
  addEventListener(_type: "ended", listener: () => void) {
    this.endedListener = listener;
  }
  end() {
    this.endedListener?.();
  }
}

const contexts: FakeContext[] = [];

class FakeContext {
  currentTime = 10;
  state = "running";
  destination = {};
  sources: FakeSource[] = [];
  constructor() {
    contexts.push(this);
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return {
      length,
      duration: length / sampleRate,
      getChannelData: () => new Float32Array(length),
    };
  }
  createBufferSource() {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  async resume() {}
  async close() {}
}

beforeEach(() => {
  contexts.length = 0;
  vi.stubGlobal("window", { AudioContext: FakeContext });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function createEngine() {
  return createAudioEngine({ onCaptureData() {}, onVolumeLevel() {} });
}

// 100 ms of 24 kHz PCM16.
const CHUNK = new Uint8Array(2400 * 2);
const MIME = "audio/pcm;rate=24000;bits=16";

test("streamed chunks are scheduled back to back and report the drain time", async () => {
  const engine = createEngine();
  await engine.initialize();
  const context = contexts[0];

  const firstDrain = engine.streamPcm(CHUNK, MIME);
  const secondDrain = engine.streamPcm(CHUNK, MIME);

  const [first, second] = context.sources;
  expect(first.startedAt).toBeCloseTo(10.05, 5);
  expect(second.startedAt).toBeCloseTo(10.15, 5);
  expect(firstDrain).toBeCloseTo(150, 3);
  expect(secondDrain).toBeCloseTo(250, 3);
});

test("a chunk that arrives after the stream drained starts slightly ahead of now", async () => {
  const engine = createEngine();
  await engine.initialize();
  const context = contexts[0];

  engine.streamPcm(CHUNK, MIME);
  context.currentTime = 20;
  engine.streamPcm(CHUNK, MIME);

  expect(context.sources[1].startedAt).toBeCloseTo(20.05, 5);
});

test("stopping the stream silences every scheduled source and restarts the schedule", async () => {
  const engine = createEngine();
  await engine.initialize();
  const context = contexts[0];

  engine.streamPcm(CHUNK, MIME);
  engine.streamPcm(CHUNK, MIME);
  engine.stopStream();

  expect(context.sources.map((source) => source.stopped)).toEqual([true, true]);
  expect(context.sources.map((source) => source.disconnected)).toEqual([true, true]);

  engine.streamPcm(CHUNK, MIME);
  expect(context.sources[2].startedAt).toBeCloseTo(10.05, 5);
});

test("a source that finished playing is released", async () => {
  const engine = createEngine();
  await engine.initialize();
  const context = contexts[0];

  engine.streamPcm(CHUNK, MIME);
  context.sources[0].end();
  engine.stopStream();

  expect(context.sources[0].stopped).toBe(false);
});
