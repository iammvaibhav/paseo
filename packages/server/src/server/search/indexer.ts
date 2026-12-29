import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { Logger } from "pino";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import { sourceLoaderExecArgv } from "../source-loader.js";
import type { IndexedChunk } from "./index-writer.js";
import type { TranscriptStamp } from "./sources.js";

/** The thread holds the provider readers and the last transcript in memory, so it ends when idle. */
const IDLE_TTL_MS = 60_000;

export type IndexerJob =
  | {
      kind: "index";
      record: StoredAgentRecord;
      stamp: TranscriptStamp;
      /** Which conversation chunks to hand to the job's `onChunks` once they are stored. */
      handOver: "all" | "changed" | "none";
    }
  /** Hands over the stored conversation without reading the transcript. */
  | { kind: "hand-over"; agentId: string }
  | { kind: "remove"; agentIds: string[] };

export type IndexerRequest = { kind: "run"; job: IndexerJob } | { kind: "next" };

export type IndexerReply =
  | { kind: "chunks"; chunks: IndexedChunk[] }
  | { kind: "done" }
  | { kind: "failed"; error: unknown }
  | { kind: "log"; line: string };

interface RunningJob {
  onChunks: (chunks: IndexedChunk[]) => void;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * Reads transcripts and writes the index on a thread of its own, one job after the other. A long
 * chat takes seconds to read and compare; on the daemon thread that stalls every client.
 */
export class TranscriptIndexer {
  private worker: Worker | null = null;
  private running: RunningJob | null = null;
  private last: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly dbPath: string,
    private readonly logger: Logger,
  ) {}

  run(job: IndexerJob, onChunks: RunningJob["onChunks"] = () => undefined): Promise<void> {
    const result = this.last.then(() => this.execute(job, onChunks));
    this.last = result.catch(() => undefined);
    return result;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.endThread();
  }

  private async execute(job: IndexerJob, onChunks: RunningJob["onChunks"]): Promise<void> {
    if (this.stopped) throw new Error("The transcript indexer has stopped");
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const worker = (this.worker ??= this.startThread());
    try {
      await new Promise<void>((resolve, reject) => {
        this.running = { onChunks, resolve, reject };
        send(worker, { kind: "run", job });
      });
    } finally {
      this.running = null;
      if (!this.stopped) {
        this.idleTimer = setTimeout(() => void this.endThread(), IDLE_TTL_MS);
        this.idleTimer.unref();
      }
    }
  }

  private startThread(): Worker {
    const isSource = import.meta.url.endsWith(".ts");
    const entry = new URL(
      isSource ? "./indexer-thread.ts" : "./indexer-thread.js",
      import.meta.url,
    );
    const worker = new Worker(entry, {
      workerData: { dbPath: this.dbPath },
      // Given at all, the list replaces the daemon's own flags.
      ...(isSource ? { execArgv: sourceLoaderExecArgv(fileURLToPath(entry)) } : {}),
      // Node prints an experimental warning when the thread loads node:sqlite; the daemon already
      // printed it once.
      stderr: true,
    });
    worker.stderr.resume();
    worker.on("message", (message: IndexerReply) => this.receive(worker, message));
    const retire = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.running?.reject(error);
    };
    worker.on("error", retire);
    worker.on("exit", (code) =>
      retire(new Error(`The transcript indexer thread exited with code ${code}`)),
    );
    worker.unref();
    return worker;
  }

  private receive(worker: Worker, message: IndexerReply): void {
    switch (message.kind) {
      case "chunks":
        try {
          this.running?.onChunks(message.chunks);
        } catch (error) {
          this.logger.warn({ err: error }, "Transcript index listener failed");
        }
        send(worker, { kind: "next" });
        return;
      case "done":
        this.running?.resolve();
        return;
      case "failed":
        this.running?.reject(message.error);
        return;
      case "log": {
        const { msg, level: _level, ...fields } = JSON.parse(message.line);
        this.logger.warn(fields, msg);
        return;
      }
    }
  }

  private async endThread(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const worker = this.worker;
    // A job that starts from here on gets a thread of its own.
    this.worker = null;
    this.running?.reject(new Error("The transcript indexer has stopped"));
    await worker?.terminate();
  }
}

function send(worker: Worker, request: IndexerRequest): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- not a window
  worker.postMessage(request);
}
