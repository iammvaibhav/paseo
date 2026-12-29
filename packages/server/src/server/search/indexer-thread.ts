import { parentPort, workerData } from "node:worker_threads";
import pino from "pino";
import { extractChunks } from "./extract.js";
import {
  conversationBatches,
  readStoredChunks,
  removeAgents,
  storeChunks,
  type IndexedChunk,
} from "./index-writer.js";
import type { IndexerJob, IndexerReply, IndexerRequest } from "./indexer.js";
import { readTranscriptEntries } from "./sources.js";
import { tryLoadNodeSqlite, type SqliteDatabase } from "./sqlite.js";

// The thread behind TranscriptIndexer: it alone writes the transcript index.

const port = parentPort!;
const { dbPath } = workerData as { dbPath: string };
let database: SqliteDatabase | null = null;
let takeNextBatch: (() => void) | null = null;

function reply(message: IndexerReply): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- not a window
  port.postMessage(message);
}

const logger = pino(
  { level: "warn", base: null, timestamp: false },
  { write: (line: string) => reply({ kind: "log", line }) },
);

async function openDatabase(): Promise<SqliteDatabase> {
  const sqlite = await tryLoadNodeSqlite();
  if (!sqlite) throw new Error("node:sqlite is unavailable in the transcript indexer thread");
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec("PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  return db;
}

/** Sends one batch at a time: a burst of messages would run on the daemon thread in one go. */
async function handOver(chunks: Iterable<IndexedChunk>, fromOrd: number): Promise<void> {
  for (const batch of conversationBatches(chunks, fromOrd)) {
    const taken = new Promise<void>((resolve) => {
      takeNextBatch = resolve;
    });
    reply({ kind: "chunks", chunks: batch });
    await taken;
  }
}

async function run(job: IndexerJob): Promise<void> {
  const db = (database ??= await openDatabase());
  switch (job.kind) {
    case "index": {
      const entries = await readTranscriptEntries(job.record, logger);
      const chunks = entries ? extractChunks(entries) : [];
      const firstChanged = storeChunks(db, job.record.id, chunks, {
        path: entries ? job.stamp.path : null,
        mtimeMs: job.stamp.mtimeMs,
      });
      if (job.handOver === "none") return;
      if (job.handOver === "changed" && firstChanged === chunks.length) return;
      const indexed = chunks.map((chunk, ord) => Object.assign(chunk, { ord }));
      return handOver(indexed, job.handOver === "all" ? 0 : firstChanged);
    }
    case "hand-over":
      return handOver(readStoredChunks(db, job.agentId), 0);
    case "remove":
      return removeAgents(db, job.agentIds);
  }
}

port.on("message", (request: IndexerRequest) => {
  if (request.kind === "next") {
    takeNextBatch?.();
    return;
  }
  run(request.job).then(
    () => reply({ kind: "done" }),
    (error: unknown) => reply({ kind: "failed", error }),
  );
});
