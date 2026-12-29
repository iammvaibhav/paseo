import { Worker } from "node:worker_threads";
import type { Logger } from "pino";

const TICK_MS = 100;
const FREEZE_THRESHOLD_MS = 500;
const SAMPLE_INTERVAL_MS = 1_000;
const MAX_SAMPLES = 5;
/** Time for the thread's last sample to arrive once the event loop runs again. */
const REPORT_DELAY_MS = 2 * TICK_MS;

/** What the event loop was busy with at one moment of a freeze. */
interface StackSample {
  at: number;
  stack: string;
}

/**
 * Runs in the worker. While the event loop is stuck it asks the daemon thread for its stack through
 * the inspector, which answers in the middle of running JavaScript without pausing it. A single
 * long native call answers only once it returns, so `at` is when the stack was taken.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { tickMs, thresholdMs, sampleIntervalMs, maxSamples } = workerData;
const clock = new BigInt64Array(workerData.clock);
const expression = \`(() => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 30;
  const { stack } = new Error();
  Error.stackTraceLimit = limit;
  return JSON.stringify({ at: Date.now(), stack });
})()\`;
let frozenSince = 0;
let samples = 0;
let sampling = false;
function sample() {
  sampling = true;
  samples += 1;
  let session;
  try {
    session = new (require("node:inspector").Session)();
    session.connectToMainThread();
  } catch {
    // This runtime has no inspector: freezes are logged without stacks.
    clearInterval(timer);
    return;
  }
  session.post("Runtime.evaluate", { expression, returnByValue: true, silent: true }, (error, reply) => {
    session.disconnect();
    sampling = false;
    if (!error && reply.result.value) parentPort.postMessage(JSON.parse(reply.result.value));
  });
}
const timer = setInterval(() => {
  const now = Date.now();
  Atomics.store(clock, 1, BigInt(now));
  const lastTick = Number(Atomics.load(clock, 0));
  if (lastTick !== frozenSince) {
    frozenSince = lastTick;
    samples = 0;
  }
  const lateMs = now - lastTick - tickMs;
  if (!sampling && samples < maxSamples && lateMs > thresholdMs + samples * sampleIntervalMs) sample();
}, tickMs);
`;

/**
 * Logs every time the daemon's event loop stands still for more than half a second: when, for how
 * long, and what it was running. `ws_runtime_metrics` has only the longest delay of each window.
 */
export class EventLoopFreezeLog {
  /** The last tick of the event loop, then the last tick of the worker. */
  private readonly clock = new BigInt64Array(new SharedArrayBuffer(16));
  private readonly timer: NodeJS.Timeout;
  private readonly worker: Worker;
  private samples: StackSample[] = [];
  private lastCpu = process.cpuUsage();

  constructor(private readonly logger: Logger) {
    this.beat(Date.now());
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: {
        clock: this.clock.buffer,
        tickMs: TICK_MS,
        thresholdMs: FREEZE_THRESHOLD_MS,
        sampleIntervalMs: SAMPLE_INTERVAL_MS,
        maxSamples: MAX_SAMPLES,
      },
    });
    this.worker.on("message", (sample: StackSample) => this.samples.push(sample));
    this.worker.on("error", (err) => logger.warn({ err }, "event_loop.freeze_sampler_failed"));
    this.worker.unref();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.worker.terminate();
  }

  private beat(now: number): void {
    Atomics.store(this.clock, 0, BigInt(now));
  }

  private tick(): void {
    const startedAt = Number(Atomics.load(this.clock, 0));
    const samplerTickedAt = Number(Atomics.load(this.clock, 1));
    const endedAt = Date.now();
    this.beat(endedAt);
    const cpu = process.cpuUsage();
    const cpuMs = Math.round(
      (cpu.user + cpu.system - this.lastCpu.user - this.lastCpu.system) / 1e3,
    );
    this.lastCpu = cpu;
    const durationMs = endedAt - startedAt - TICK_MS;
    if (durationMs <= FREEZE_THRESHOLD_MS) return;
    // The other thread stood still too: the computer slept, or the whole process got no CPU.
    const wholeProcess = samplerTickedAt < startedAt + FREEZE_THRESHOLD_MS;
    setTimeout(() => {
      this.report({ startedAt, endedAt, durationMs, cpuMs, wholeProcess });
    }, REPORT_DELAY_MS).unref();
  }

  private report(freeze: {
    startedAt: number;
    endedAt: number;
    durationMs: number;
    cpuMs: number;
    wholeProcess: boolean;
  }): void {
    const { startedAt, endedAt, ...rest } = freeze;
    const running = this.samples
      .filter(({ at }) => at >= startedAt && at <= endedAt)
      .map(({ at, stack }) => ({ atMs: at - startedAt, stack: frames(stack) }));
    this.samples = this.samples.filter(({ at }) => at > endedAt);
    this.logger.warn(
      {
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        ...rest,
        running,
      },
      "event_loop.freeze",
    );
  }
}

/** The stack from the innermost function out, without the sampling itself and Node's timers. */
function frames(stack: string): string[] {
  return stack
    .split("\n")
    .slice(1)
    .map((line) => line.trim().replace(/^at /, ""))
    .filter((frame) => !frame.startsWith("<anonymous>") && !frame.includes("(node:internal/"));
}
