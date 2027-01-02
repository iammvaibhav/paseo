import { describe, expect, test } from "vitest";
import { createPcmStreamPlayer } from "./pcm-stream-player.web";

const RATE = 24000;
// Chrome 152 replaced the start of chunks this long with one repeated 128-sample block when each
// chunk played on its own AudioBufferSourceNode.
const CHUNK_SAMPLES = 6720;

/** A ramp that never reaches zero, so the first sample played is easy to find. */
function ramp(start: number, length: number): Int16Array {
  const samples = new Int16Array(length);
  for (let i = 0; i < length; i += 1) samples[i] = ((start + i) % 20000) + 1;
  return samples;
}

function bytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer.slice(0));
}

function asPlayed(samples: Int16Array): number[] {
  return Array.from(samples, (sample) => Math.fround(sample / 32768));
}

/** Lets the worklet take the messages posted to it before rendering starts. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function renderFrom(context: OfflineAudioContext): Promise<Float32Array> {
  const rendered = (await context.startRendering()).getChannelData(0);
  const start = rendered.findIndex((value) => value !== 0);
  expect(start).toBeGreaterThanOrEqual(0);
  return rendered.subarray(start);
}

describe("PCM stream player", () => {
  test("plays chunks back to back, sample for sample, and reports when they drain", async () => {
    const chunks = Array.from({ length: 4 }, (_, index) =>
      ramp(index * CHUNK_SAMPLES, CHUNK_SAMPLES),
    );
    const context = new OfflineAudioContext({
      numberOfChannels: 1,
      length: CHUNK_SAMPLES * (chunks.length + 1),
      sampleRate: RATE,
    });
    const player = createPcmStreamPlayer(context);

    const drains = chunks.map((chunk) => player.push(bytes(chunk)));
    expect(drains.map(Math.round)).toEqual([280, 560, 840, 1120]);
    await player.ready;
    await settle();

    const played = await renderFrom(context);
    const expected = chunks.flatMap(asPlayed);
    expect(Array.from(played.subarray(0, expected.length))).toEqual(expected);
    expect(played.subarray(expected.length).every((value) => value === 0)).toBe(true);
  });

  test("flush drops what has not played, and the next audio starts the drain clock over", async () => {
    const context = new OfflineAudioContext({
      numberOfChannels: 1,
      length: RATE,
      sampleRate: RATE,
    });
    const player = createPcmStreamPlayer(context);
    await player.ready;

    player.push(bytes(ramp(0, RATE / 2)));
    player.flush();
    const after = ramp(5000, 2400);
    expect(Math.round(player.push(bytes(after)))).toBe(100);
    await settle();

    const played = await renderFrom(context);
    expect(Array.from(played.subarray(0, after.length))).toEqual(asPlayed(after));
    expect(played.subarray(after.length).every((value) => value === 0)).toBe(true);
  });
});
