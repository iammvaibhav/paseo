import { readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTempDirSync, removeTempDir } from "../../../../../test-utils/temp-dir.js";
import {
  type CallEvent,
  clockAt,
  listCalls,
  parseMoment,
  readSound,
  soundStops,
  toWav,
  type VoiceCall,
} from "./read.js";
import { CallRecorder } from "./recorder.js";
import { callsDir, KEEP_CALLS_MS, pruneCalls } from "./store.js";
import { readTrack, TrackWriter } from "./track.js";

const logger = pino({ level: "silent" });
let home: string;
beforeEach(() => {
  home = createTempDirSync("voice-calls-");
});
afterEach(() => removeTempDir(home));

function tone(ms: number, rate: number, hz = 440): Buffer {
  const pcm = Buffer.alloc(Math.round((ms * rate) / 1000) * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    pcm.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  }
  return pcm;
}

function loudness(samples: Int16Array): number {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}

function record(overrides: Partial<ConstructorParameters<typeof CallRecorder>[0]> = {}) {
  return new CallRecorder({ paseoHome: home, callId: "abc12345", logger, ...overrides });
}

function callOf(events: CallEvent[], startedAt = "2026-12-29T13:34:20.500Z"): VoiceCall {
  return {
    id: "c",
    dir: home,
    startedAt: new Date(startedAt),
    durationMs: 120_000,
    timeZone: "Asia/Kolkata",
    agents: [],
    provider: "gemini",
    bytes: 0,
    events,
  };
}

describe("tracks", () => {
  test("sound comes back close to what it was, at a quarter of the size, also after a cut-off chunk", () => {
    const writer = new TrackWriter(16_000);
    const pcm = tone(1_000, 16_000);
    const first = writer.encode(pcm.subarray(0, 16_002), 10, 0);
    const second = writer.encode(pcm.subarray(16_002), 520, 7);
    const file = Buffer.concat([writer.header, first, second]);
    expect(file.length).toBeLessThan(pcm.length / 3.9);
    const { rate, chunks } = readTrack(file);
    expect(rate).toBe(16_000);
    expect(chunks.map(({ atMs, turn, samples }) => [atMs, turn, samples.length])).toEqual([
      [10, 0, 8_001],
      [520, 7, 7_999],
    ]);
    const back = chunks.flatMap(({ samples }) => Array.from(samples));
    const errors = back.map((value, index) => value - pcm.readInt16LE(index * 2));
    expect(loudness(Int16Array.from(errors.slice(200)))).toBeLessThan(300);
    expect(readTrack(file.subarray(0, file.length - 5)).chunks).toHaveLength(1);
  });
});

describe("CallRecorder", () => {
  test("keeps both sides and the log where only the user can read them", async () => {
    const recorder = record();
    recorder.event("call", {
      callId: "abc12345",
      at: new Date().toISOString(),
      agent: "Wren",
      provider: "gemini",
    });
    recorder.microphone(tone(100, 16_000));
    recorder.event("model_speaks", { turn: 1, group: "g1" });
    recorder.model(tone(400, 24_000).toString("base64"), 1);
    recorder.clientEvent("play", 0, { group: "g1" });
    recorder.clientEvent("device", 0, { timeZone: "Asia/Kolkata" });
    expect(recorder.microphoneLevel()).toBeGreaterThan(-20);
    await recorder.close();

    const root = callsDir(home);
    const [call] = await listCalls(home);
    expect(call).toMatchObject({ id: "abc12345", agents: ["Wren"], timeZone: "Asia/Kolkata" });
    expect(statSync(root).mode & 0o777).toBe(0o700);
    for (const file of readdirSync(call!.dir)) {
      expect(statSync(path.join(call!.dir, file)).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(root)).toContain("CACHEDIR.TAG");
    const sound = await readSound(call!, 0, 600);
    expect(loudness(sound.model.subarray(2_000, 8_000))).toBeGreaterThan(4_000);
    expect(loudness(sound.played.subarray(2_000, 8_000))).toBeGreaterThan(4_000);
    expect(toWav([sound.mic, sound.model]).length).toBe(44 + sound.mic.length * 4);
  });

  test("a full disk, a folder that cannot be made and the user each end the recording, never the call", async () => {
    const full = record({ freeBytes: async () => 1_000 });
    await vi.waitFor(() => expect(full.isOn).toBe(false));
    full.microphone(tone(100, 16_000));
    full.event("anything");
    await full.close();

    writeFileSync(path.join(home, "file"), "");
    const nowhere = record({ paseoHome: path.join(home, "file") });
    nowhere.model(tone(100, 24_000).toString("base64"), 1);
    await vi.waitFor(() => expect(nowhere.isOn).toBe(false));
    await nowhere.close();

    const stopped = record({ callId: "stopped1" });
    stopped.event("call", { callId: "stopped1", at: new Date().toISOString() });
    stopped.setOn(false);
    stopped.event("secret");
    stopped.setOn(true);
    stopped.event("heard");
    await stopped.close();
    const call = (await listCalls(home)).find(({ id }) => id === "stopped1");
    expect(call!.events.map(({ ev }) => ev)).toEqual([
      "call",
      "recording_off",
      "recording_on",
      "heard",
    ]);
  });

  test("a daemon that stands still is in the log with the time it began", async () => {
    const recorder = record();
    recorder.event("call", { callId: "abc12345", at: new Date().toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const from = Date.now();
    while (Date.now() - from < 700);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await recorder.close();
    const [call] = await listCalls(home);
    const freeze = call!.events.find(({ ev }) => ev === "daemon_freeze")!;
    expect(freeze.ms).toBeGreaterThan(500);
    expect(Math.abs(call!.startedAt.getTime() + freeze.t - from)).toBeLessThan(150);
  });
});

describe("pruneCalls", () => {
  test("deletes calls after seven days and the oldest beyond the cap, never one that runs", async () => {
    const now = Date.now();
    const add = async (name: string, ageMs: number, bytes: number) => {
      const dir = path.join(callsDir(home), name);
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "log.jsonl");
      writeFileSync(file, "x".repeat(bytes));
      utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
    };
    await add("running", 0, 900);
    await add("yesterday", 24 * 60 * 60_000, 300);
    await add("older", 2 * 24 * 60 * 60_000, 300);
    await add("week", KEEP_CALLS_MS + 1_000, 10);
    expect(await pruneCalls(home, { now, maxBytes: 1_300 })).toBe(2);
    expect(readdirSync(callsDir(home)).toSorted()).toEqual(["running", "yesterday"]);
    expect(await pruneCalls(path.join(home, "none"))).toBe(0);
  });
});

describe("why the sound stopped", () => {
  const cut = { t: 1_000, ev: "model_cut", sentMs: 5_000, heardMs: 2_000, said: "based", db: -31 };
  const why = (events: CallEvent[]) => soundStops(callOf(events)).map((stop) => stop.why);

  test("tells the user's words from a noise, from Paseo and from the model itself", () => {
    expect(
      why([
        { ...cut, cause: "microphone" },
        { t: 3_000, ev: "user_said", text: "Wait" },
      ])[0],
    ).toContain('the user spoke: "Wait"');
    expect(
      why([
        { ...cut, cause: "microphone" },
        { t: 3_000, ev: "model_speaks" },
        { t: 9_000, ev: "user_said", text: "Later" },
      ])[0],
    ).toMatch(/no words, so noise or its own echo \(microphone at -31 dB\)/);
    expect(why([{ ...cut, cause: "message" }])[0]).toContain("Paseo gave the voice a message");
    expect(why([{ ...cut, cause: "model" }])[0]).toContain("stopped by itself");
    expect(
      why([
        { t: 1, ev: "model_done", said: "the transition based" },
        { t: 2, ev: "model_done", said: "All done." },
        { t: 3, ev: "daemon_freeze", ms: 3_500 },
        { t: 4, ev: "app.underrun", gapMs: 300 },
        { t: 5, ev: "model_closed", code: 1011 },
      ]),
    ).toEqual([
      expect.stringContaining("in the middle of a sentence"),
      "the daemon stood still for 3500 ms",
      "the app had no sound left to play for 300 ms",
      "the voice model closed the connection (1011)",
    ]);
  });

  test("a moment is found by the user's clock", () => {
    const call = callOf([]);
    expect(clockAt(call, 0)).toBe("19:04:20.5");
    expect(parseMoment(call, "19:05:18")).toBe(58_000);
    expect(parseMoment(call, "19:05")).toBe(40_000);
    expect(parseMoment(call, "19:04")).toBe(0);
    expect(parseMoment(call, "+1:30")).toBe(90_000);
    expect(() => parseMoment(call, "18:00")).toThrow("The call ran from 19:04:20.5");
    expect(() => parseMoment(call, "noon")).toThrow("is no time");
  });
});
