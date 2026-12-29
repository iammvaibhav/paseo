import { promises as fs } from "node:fs";
import path from "node:path";
import { callsDir, LOG_FILE, MIC_FILE, MODEL_FILE } from "./store.js";
import { readTrack, type TrackChunk } from "./track.js";

/** One line of a call's log: `t` ms after the call began, and what happened. */
export interface CallEvent extends Record<string, unknown> {
  t: number;
  ev: string;
}

export interface VoiceCall {
  id: string;
  dir: string;
  startedAt: Date;
  durationMs: number;
  /** The user's time zone, as the app said; the host's without it. */
  timeZone: string;
  agents: string[];
  provider: string;
  bytes: number;
  events: CallEvent[];
}

function parseLog(text: string): CallEvent[] {
  const events = text.split("\n").flatMap((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return event && typeof event === "object" && "t" in event ? [event as CallEvent] : [];
    } catch {
      // Empty, or cut off when the daemon stopped in the middle of it.
      return [];
    }
  });
  // What the app reports arrives later than it happened.
  return events.toSorted((a, b) => a.t - b.t);
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

async function readCall(dir: string): Promise<VoiceCall | null> {
  const events = parseLog(await fs.readFile(path.join(dir, LOG_FILE), "utf8").catch(() => ""));
  const call = events.find(({ ev }) => ev === "call");
  if (!call) return null;
  const files = await fs.readdir(dir);
  const sizes = await Promise.all(files.map(async (f) => (await fs.stat(path.join(dir, f))).size));
  const named = events.filter(({ ev }) => ev === "call" || ev === "agent");
  const zone = textOf(events.find(({ ev }) => ev === "app.device")?.timeZone);
  return {
    id: textOf(call.callId),
    dir,
    startedAt: new Date(Date.parse(textOf(call.at)) - call.t),
    durationMs: events.at(-1)!.t,
    timeZone: zone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    agents: [...new Set(named.map(({ agent }) => textOf(agent) || "(untitled)"))],
    provider: textOf(call.provider),
    bytes: sizes.reduce((sum, size) => sum + size, 0),
    events,
  };
}

/** The calls kept on this host, the latest first. */
export async function listCalls(paseoHome: string): Promise<VoiceCall[]> {
  const root = callsDir(paseoHome);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((entry) => entry.isDirectory()).map(({ name }) => name);
  const calls = await Promise.all(
    dirs.toSorted((a, b) => b.localeCompare(a)).map((name) => readCall(path.join(root, name))),
  );
  return calls.filter((call) => call !== null);
}

/** Wall clock time in the call, in the user's time zone. */
export function clockAt(call: VoiceCall, atMs: number): string {
  const at = new Date(call.startedAt.getTime() + atMs);
  const time = at.toLocaleTimeString("en-GB", { timeZone: call.timeZone });
  return `${time}.${Math.floor(at.getUTCMilliseconds() / 100)}`;
}

/** "18:42", "18:42:07" on the user's clock, or "3:20" with a leading "+" from the call's start. */
export function parseMoment(call: VoiceCall, moment: string): number {
  const match = /^(\+?)(\d+):(\d\d)(?::(\d\d))?$/.exec(moment.trim());
  if (!match) throw new Error(`"${moment}" is no time: use 18:42, 18:42:07 or +3:20`);
  const [, plus, first, second, third] = match;
  if (plus) {
    const parts = [first, second, third].filter((part) => part !== undefined).map(Number);
    return parts.reduce((sum, part) => sum * 60 + part, 0) * 1_000;
  }
  const wanted = (Number(first) * 60 + Number(second)) * 60 + Number(third ?? 0);
  const [h, m, s] = clockAt(call, 0).split(/[:.]/).map(Number);
  const day = 24 * 60 * 60;
  // A time without seconds is the whole minute, also when the call began within it.
  const started = h! * 3_600 + m! * 60 + (third === undefined ? 0 : s!);
  const offset = (((wanted - started) % day) + day) % day;
  const atMs = (offset - (third === undefined ? s! : 0)) * 1_000;
  if (atMs > call.durationMs + 60_000) {
    throw new Error(`The call ran from ${clockAt(call, 0)} to ${clockAt(call, call.durationMs)}`);
  }
  return Math.max(0, atMs);
}

/** How long after a sound that cut the voice off the user's words may take to be written down. */
const WORDS_AFTER_MS = 12_000;
const SHORT_GAP_MS = 250;
/** A shorter hole is a hitch at most. */
const HEARD_GAP_MS = 80;

function cutReason(events: readonly CallEvent[], index: number): string {
  const cut = events[index]!;
  const level = typeof cut.db === "number" ? ` (microphone at ${cut.db} dB)` : "";
  switch (cut.cause) {
    case "message":
      return "Paseo gave the voice a message while it was speaking";
    case "switch":
      return "a switch to another agent";
    case "microphone": {
      const next = events
        .slice(index + 1)
        .find(
          ({ ev, t }) => t <= cut.t + WORDS_AFTER_MS && ["user_said", "model_speaks"].includes(ev),
        );
      return next?.ev === "user_said"
        ? `the user spoke: ${JSON.stringify(next.text)}${level}`
        : `a sound at the microphone that was no words, so noise or its own echo${level}`;
    }
    default:
      return `the voice model stopped by itself${level}`;
  }
}

/** Why the sound stopped or broke at this event, in words; null when it did not. */
export function soundStop(events: readonly CallEvent[], index: number): string | null {
  const event = events[index]!;
  const { ev } = event;
  const said = textOf(event.said);
  if (ev === "model_cut" && Number(event.sentMs) > 0) {
    return `cut off after ${event.heardMs} of ${event.sentMs} ms, at "…${said.slice(-50)}": ${cutReason(events, index)}`;
  }
  if (ev === "model_done" && said && !/[.!?…"')\]]$/.test(said)) {
    return `the voice model ended its turn in the middle of a sentence: "…${said.slice(-50)}"`;
  }
  if (ev === "daemon_freeze") return `the daemon stood still for ${event.ms} ms`;
  if (ev === "model_closed") return `the voice model closed the connection (${event.code})`;
  if (ev === "app.underrun" && Number(event.gapMs) >= HEARD_GAP_MS)
    return `the app had no sound left to play for ${event.gapMs} ms`;
  if (ev === "app.stalled") return `the device did not play for ${event.ms} ms`;
  if (ev === "app.lost_host") return "the app lost its connection to the host";
  return null;
}

/** The moments of a call when the sound stopped, and why. */
export function soundStops(call: VoiceCall): Array<{ t: number; why: string }> {
  return call.events.flatMap((event, index) => {
    const why = soundStop(call.events, index);
    return why ? [{ t: event.t, why }] : [];
  });
}

export type TrackName = "mic" | "model" | "played";

async function chunksOf(call: VoiceCall, file: string): Promise<TrackChunk[]> {
  const data = await fs.readFile(path.join(call.dir, file)).catch(() => null);
  return data && data.length > 0 ? readTrack(data).chunks : [];
}

const RATE = 24_000;
const samplesOf = (ms: number) => Math.round((ms * RATE) / 1_000);

/** Copies `samples` into the window at `atMs`; later sound goes on top of earlier sound. */
function place(out: Int16Array, samples: Int16Array, atMs: number, untilMs = Infinity): void {
  const from = samplesOf(atMs);
  const end = Math.min(out.length, untilMs === Infinity ? out.length : samplesOf(untilMs));
  for (let i = Math.max(0, -from); i < samples.length && from + i < end; i++) {
    out[from + i] = samples[i]!;
  }
}

/** The microphone's 16 kHz, in the 24 kHz of the voice. */
function to24k(samples: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor((samples.length * 3) / 2));
  for (let i = 0; i < out.length; i++) {
    const at = (i * 2) / 3;
    const left = samples[Math.floor(at)]!;
    const right = samples[Math.min(samples.length - 1, Math.floor(at) + 1)]!;
    out[i] = Math.round(left + (right - left) * (at % 1));
  }
  return out;
}

/**
 * The call's sound between two moments, one track for each side: what the microphone sent, what the
 * voice model sent, and what the app played. A chunk that arrives before the one ahead of it has
 * ended is laid after it, as it would play.
 */
export async function readSound(
  call: VoiceCall,
  fromMs: number,
  toMs: number,
): Promise<Record<TrackName, Int16Array>> {
  const empty = () => new Int16Array(samplesOf(toMs - fromMs));
  const tracks = { mic: empty(), model: empty(), played: empty() };
  let end = 0;
  for (const chunk of await chunksOf(call, MIC_FILE)) {
    const samples = to24k(chunk.samples);
    const ms = (samples.length / RATE) * 1_000;
    // The chunk was spoken before it arrived.
    const at = Math.max(end, chunk.atMs - ms);
    end = at - end < SHORT_GAP_MS ? end + ms : at + ms;
    place(tracks.mic, samples, end - ms - fromMs);
  }
  const model = await chunksOf(call, MODEL_FILE);
  end = 0;
  for (const chunk of model) {
    const at = Math.max(end, chunk.atMs);
    end = at + (chunk.samples.length / RATE) * 1_000;
    place(tracks.model, chunk.samples, at - fromMs);
  }
  const { events } = call;
  for (const start of events.filter(({ ev }) => ev === "app.play")) {
    const turn = events.find(
      ({ ev, group }) => ev === "model_speaks" && group === start.group,
    )?.turn;
    // A cut silences everything that is still queued.
    const cut = events.find(({ ev, t }) => ev === "app.cut" && t >= start.t);
    const gaps = events.filter(({ ev, group }) => ev === "app.underrun" && group === start.group);
    let at = start.t + Number(start.inMs ?? 0);
    let playedMs = 0;
    for (const { samples } of model.filter((chunk) => chunk.turn === turn)) {
      // An empty buffer puts silence before the chunk that ended it.
      const gap = gaps.find(({ atPlayedMs }) => Math.abs(Number(atPlayedMs) - playedMs) < 1);
      if (gap) at += Number(gap.gapMs);
      place(tracks.played, samples, at - fromMs, cut ? cut.t - fromMs : Infinity);
      const ms = (samples.length / RATE) * 1_000;
      at += ms;
      playedMs += ms;
    }
  }
  return tracks;
}

/** A WAV file with one channel for each track. */
export function toWav(tracks: readonly Int16Array[]): Buffer {
  const channels = tracks.length;
  const count = tracks[0]!.length;
  const bytes = count * channels * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write("WAVEfmt ", 8, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(bytes, 40);
  for (let i = 0; i < count; i++) {
    for (let channel = 0; channel < channels; channel++) {
      wav.writeInt16LE(tracks[channel]![i]!, 44 + (i * channels + channel) * 2);
    }
  }
  return wav;
}
