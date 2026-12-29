/**
 * What this device played of a live voice call and what its microphone and connection did. The
 * host of the call keeps it with the recording: the sound can drop between what the voice model
 * sent and what was heard, and only the app sees that.
 */
export interface CallTraceEvent {
  ago: number;
  kind: string;
  [detail: string]: unknown;
}

export interface CallTraceDevice {
  microphone?: string;
  /** State of the audio output: "running", "suspended", … */
  output?: string;
  /** Runs with the sound, and stands still when the device does not play. */
  outputClockMs?: number;
  [detail: string]: unknown;
}

export interface CallTraceDeps {
  send(events: CallTraceEvent[]): void;
  /** What the audio engine uses now. */
  readDevice(): CallTraceDevice;
  /** Round-trip to the host of the call, in ms. */
  measureRoundTrip(): Promise<number>;
}

const SEND_MS = 2_000;
const STATS_MS = 5_000;
const ROUND_TRIP_MS = 10_000;
const CLOCK_MS = 500;
/** The device's clock fell this far behind while it had sound to play. */
const STALL_MS = 200;
const MAX_EVENTS = 400;
/** PCM16 mono at 24 kHz. */
const OUTPUT_BYTES_PER_MS = 48;
/** The queue ran empty for this long before a chunk of the same turn: that is heard. */
const UNDERRUN_MS = 20;

interface PlayingGroup {
  id: string;
  queuedMs: number;
  /** When all of it will have played. */
  endsAt: number;
  lastChunkAt: number;
  maxArrivalGapMs: number;
}

export interface CallTrace {
  /** A chunk went to the speaker's queue, which now lasts `queueMs`. */
  played(groupId: string, bytes: number, queueMs: number): void;
  /** The sound was stopped before its end. */
  cut(reason: string): void;
  /** The microphone's level, 0 to 1, and whether it was sent. */
  level(level: number, isMuted: boolean): void;
  event(kind: string, detail?: Record<string, unknown>): void;
  /** Sends what is left and stops. */
  close(): void;
}

export function createCallTrace(deps: CallTraceDeps): CallTrace {
  const waiting: Array<{ at: number; kind: string; detail: Record<string, unknown> }> = [];
  let playing: PlayingGroup | null = null;
  let device = "";
  let clock: { at: number; outputMs: number } | null = null;
  let mic = { count: 0, sum: 0, peak: 0, muted: 0 };

  function event(kind: string, detail: Record<string, unknown> = {}, at = Date.now()): void {
    waiting.push({ at, kind, detail });
    if (waiting.length > MAX_EVENTS) waiting.shift();
  }

  function finishPlaying(): void {
    if (!playing) return;
    const { id, queuedMs, endsAt, maxArrivalGapMs } = playing;
    const detail = { group: id, playedMs: Math.round(queuedMs), maxArrivalGapMs };
    event("played", detail, Math.min(Date.now(), endsAt));
    playing = null;
  }

  function send(): void {
    if (playing && Date.now() > playing.endsAt + STATS_MS) finishPlaying();
    if (waiting.length === 0) return;
    const now = Date.now();
    const events: CallTraceEvent[] = [];
    for (const { at, kind, detail } of waiting.splice(0)) {
      events.push({ ...detail, ago: now - at, kind });
    }
    deps.send(events);
  }

  function noteStats(): void {
    const { outputClockMs: _clock, ...now } = deps.readDevice();
    const key = JSON.stringify(now);
    if (key !== device) {
      device = key;
      event("device", now);
    }
    if (mic.count === 0) return;
    event("microphone", {
      level: Number((mic.sum / mic.count).toFixed(3)),
      peak: Number(mic.peak.toFixed(3)),
      ...(mic.muted > 0 ? { mutedPercent: Math.round((mic.muted / mic.count) * 100) } : {}),
    });
    mic = { count: 0, sum: 0, peak: 0, muted: 0 };
  }

  function noteStall(): void {
    const isPlaying = playing !== null && Date.now() < playing.endsAt;
    const outputMs = isPlaying ? deps.readDevice().outputClockMs : undefined;
    const now = outputMs === undefined ? null : { at: Date.now(), outputMs };
    if (clock && now) {
      const lostMs = Math.round(now.at - clock.at - (now.outputMs - clock.outputMs));
      if (lostMs >= STALL_MS) event("stalled", { ms: lostMs }, clock.at);
    }
    clock = now;
  }

  function noteRoundTrip(): void {
    deps
      .measureRoundTrip()
      .then((ms) => event("round_trip", { ms: Math.round(ms) }))
      .catch(() => event("round_trip", { ms: null }));
  }

  noteStats();
  noteRoundTrip();
  const timers = [
    setInterval(send, SEND_MS),
    setInterval(noteStats, STATS_MS),
    setInterval(noteStall, CLOCK_MS),
    setInterval(noteRoundTrip, ROUND_TRIP_MS),
  ];

  return {
    played(groupId, bytes, queueMs) {
      const now = Date.now();
      const chunkMs = bytes / OUTPUT_BYTES_PER_MS;
      if (playing?.id !== groupId) {
        finishPlaying();
        playing = { id: groupId, queuedMs: 0, endsAt: now, lastChunkAt: now, maxArrivalGapMs: 0 };
        event("play", { group: groupId, inMs: Math.max(0, Math.round(queueMs - chunkMs)) });
      } else {
        const gapMs = Math.round(now - playing.endsAt);
        if (gapMs >= UNDERRUN_MS) {
          const atPlayedMs = Math.round(playing.queuedMs);
          event("underrun", { group: groupId, gapMs, atPlayedMs }, playing.endsAt);
        }
        playing.maxArrivalGapMs = Math.max(playing.maxArrivalGapMs, now - playing.lastChunkAt);
      }
      playing.queuedMs += chunkMs;
      playing.endsAt = now + queueMs;
      playing.lastChunkAt = now;
    },

    cut(reason) {
      if (!playing) return;
      const leftMs = Math.round(playing.endsAt - Date.now());
      if (leftMs <= 0) {
        finishPlaying();
        return;
      }
      const { id, queuedMs } = playing;
      event("cut", {
        group: id,
        reason,
        playedMs: Math.max(0, Math.round(queuedMs - leftMs)),
        leftMs,
      });
      playing = null;
    },

    level(level, isMuted) {
      mic.count += 1;
      mic.sum += level;
      mic.peak = Math.max(mic.peak, level);
      if (isMuted) mic.muted += 1;
    },

    event,

    close() {
      for (const timer of timers) clearInterval(timer);
      finishPlaying();
      noteStats();
      send();
    },
  };
}
