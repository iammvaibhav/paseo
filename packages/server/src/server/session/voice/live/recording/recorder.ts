import { promises as fs } from "node:fs";
import path from "node:path";
import type pino from "pino";
import { createCallDir, LOG_FILE, MIC_FILE, MODEL_FILE, pruneCalls } from "./store.js";
import { TrackWriter } from "./track.js";

const FLUSH_MS = 1_000;
/** Audio of about ten minutes: a disk this far behind is not going to catch up. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
/** One call never takes more than this. */
const MAX_CALL_BYTES = 300 * 1024 * 1024;
const MIN_FREE_BYTES = 2 * 1024 ** 3;
const FREE_CHECK_MS = 30_000;
/** The daemon's clock ticks this often; a tick this late means that the daemon stood still. */
const TICK_MS = 100;
const FREEZE_MS = 400;
/** The level of the microphone is measured over this long before something happens. */
const LEVEL_WINDOW_MS = 700;

type FileKey = "log" | "mic" | "model";
const FILES: Record<FileKey, string> = { log: LOG_FILE, mic: MIC_FILE, model: MODEL_FILE };

export interface CallRecorderDeps {
  paseoHome: string;
  callId: string;
  logger: pino.Logger;
  /** Free bytes where the recordings are. */
  freeBytes?: (dir: string) => Promise<number>;
}

async function freeBytesOf(dir: string): Promise<number> {
  const { bavail, bsize } = await fs.statfs(dir);
  return bavail * bsize;
}

/**
 * Keeps what a voice call did and how it sounded, to find out afterwards why the sound stopped.
 * Everything is collected in memory and written in the background: a slow or full disk ends the
 * recording and never touches the call. Nothing here throws.
 */
export class CallRecorder {
  private readonly startedAt = Date.now();
  private readonly tracks = { mic: new TrackWriter(16_000), model: new TrackWriter(24_000) };
  private readonly waiting: Record<FileKey, Buffer[]> = { log: [], mic: [], model: [] };
  private waitingBytes = 0;
  private writtenBytes = 0;
  private writing: Promise<void> = Promise.resolve();
  private isWriting = false;
  private dir: string | null = null;
  private failed = false;
  private isPaused = false;
  private readonly timers: Array<ReturnType<typeof setInterval>>;
  private lastTickAt = Date.now();
  private levels: Array<{ at: number; power: number }> = [];

  constructor(private readonly deps: CallRecorderDeps) {
    this.waiting.mic.push(this.tracks.mic.header);
    this.waiting.model.push(this.tracks.model.header);
    this.timers = [
      setInterval(() => this.flush(), FLUSH_MS),
      setInterval(() => this.tick(), TICK_MS),
      setInterval(() => void this.checkDisk(), FREE_CHECK_MS),
    ];
    for (const timer of this.timers) timer.unref();
    this.writing = this.open();
  }

  /** The call is being recorded. */
  get isOn(): boolean {
    return !this.failed && !this.isPaused;
  }

  /** The user switched recording off or on in the call. What was recorded stays. */
  setOn(isOn: boolean): void {
    if (this.failed || isOn === !this.isPaused) return;
    if (!isOn) this.event("recording_off", { by: "user" });
    this.isPaused = !isOn;
    if (isOn) this.event("recording_on", { by: "user" });
  }

  event(kind: string, data: Record<string, unknown> = {}, atMs = this.now()): void {
    if (!this.isOn) return;
    this.push(
      "log",
      Buffer.from(`${JSON.stringify({ t: Math.round(atMs), ev: kind, ...data })}\n`),
    );
  }

  /** What the client says happened `agoMs` before now. */
  clientEvent(kind: string, agoMs: number, data: Record<string, unknown>): void {
    this.event(`app.${kind}`, data, Math.max(0, this.now() - agoMs));
  }

  /** What the microphone sent: PCM16 mono at 16 kHz. */
  microphone(pcm: Buffer): void {
    if (!this.isOn) return;
    this.measure(pcm);
    this.push("mic", this.tracks.mic.encode(pcm, this.now(), 0));
  }

  /** What the voice model sent: PCM16 mono at 24 kHz. */
  model(base64: string, turn: number): void {
    if (!this.isOn) return;
    this.push("model", this.tracks.model.encode(Buffer.from(base64, "base64"), this.now(), turn));
  }

  /** How loud the microphone was just now, in dB below full scale; null without sound from it. */
  microphoneLevel(): number | null {
    const since = Date.now() - LEVEL_WINDOW_MS;
    const recent = this.levels.filter(({ at }) => at >= since);
    if (recent.length === 0) return null;
    const power = recent.reduce((sum, level) => sum + level.power, 0) / recent.length;
    return power <= 0 ? -96 : Math.round(10 * Math.log10(power));
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.flush();
    await this.writing;
    if (this.waitingBytes > 0) this.flush();
    await this.writing;
  }

  private now(): number {
    return Date.now() - this.startedAt;
  }

  private measure(pcm: Buffer): void {
    const count = pcm.length >> 1;
    let sum = 0;
    // Every fourth sample is enough for a level.
    for (let i = 0; i < count; i += 4) sum += (pcm.readInt16LE(i * 2) / 32_768) ** 2;
    const now = Date.now();
    this.levels.push({ at: now, power: sum / Math.max(1, Math.ceil(count / 4)) });
    while (this.levels[0] && this.levels[0].at < now - LEVEL_WINDOW_MS) this.levels.shift();
  }

  private tick(): void {
    const now = Date.now();
    const lateMs = now - this.lastTickAt - TICK_MS;
    if (lateMs >= FREEZE_MS) {
      this.event("daemon_freeze", { ms: lateMs }, this.lastTickAt + TICK_MS - this.startedAt);
    }
    this.lastTickAt = now;
  }

  private push(key: FileKey, data: Buffer): void {
    this.waiting[key].push(data);
    this.waitingBytes += data.length;
    if (this.waitingBytes > MAX_WAITING_BYTES) this.fail("the disk is too slow");
    else if (this.writtenBytes > MAX_CALL_BYTES) this.fail("the call reached its size limit");
  }

  private async open(): Promise<void> {
    try {
      this.dir = await createCallDir(
        this.deps.paseoHome,
        this.deps.callId,
        new Date(this.startedAt),
      );
      await this.checkDisk();
      await pruneCalls(this.deps.paseoHome);
    } catch (error) {
      this.fail("the folder could not be made", error);
    }
  }

  private async checkDisk(): Promise<void> {
    if (!this.dir || this.failed) return;
    try {
      const free = await (this.deps.freeBytes ?? freeBytesOf)(this.dir);
      if (free < MIN_FREE_BYTES) this.fail("the disk is nearly full");
    } catch (error) {
      this.fail("the disk could not be checked", error);
    }
  }

  private flush(): void {
    if (this.failed || this.isWriting || this.waitingBytes === 0) return;
    const batch = (Object.keys(FILES) as FileKey[]).flatMap((key) => {
      const parts = this.waiting[key];
      if (parts.length === 0) return [];
      this.waiting[key] = [];
      return [{ key, data: parts.length === 1 ? parts[0]! : Buffer.concat(parts) }];
    });
    this.waitingBytes = 0;
    this.isWriting = true;
    this.writing = this.writing.then(() => this.write(batch));
  }

  private async write(batch: ReadonlyArray<{ key: FileKey; data: Buffer }>): Promise<void> {
    try {
      if (this.failed || !this.dir) return;
      for (const { key, data } of batch) {
        await fs.appendFile(path.join(this.dir, FILES[key]), data, { mode: 0o600 });
        this.writtenBytes += data.length;
      }
    } catch (error) {
      this.fail("writing failed", error);
    } finally {
      this.isWriting = false;
    }
  }

  private fail(reason: string, error?: unknown): void {
    if (this.failed) return;
    const { callId, logger } = this.deps;
    logger.warn({ callId, reason, err: error }, "live_voice.recording_stopped");
    this.failed = true;
    for (const key of Object.keys(FILES) as FileKey[]) this.waiting[key] = [];
    this.waitingBytes = 0;
    if (!this.dir) return;
    const line = `${JSON.stringify({ t: this.now(), ev: "recording_stopped", reason })}\n`;
    void fs.appendFile(path.join(this.dir, LOG_FILE), line, { mode: 0o600 }).catch(() => undefined);
  }
}
