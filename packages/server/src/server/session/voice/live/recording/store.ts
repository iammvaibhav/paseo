import { promises as fs } from "node:fs";
import path from "node:path";
import type pino from "pino";

/** Calls older than this are deleted, and the oldest ones earlier when all take more than the cap. */
export const KEEP_CALLS_MS = 7 * 24 * 60 * 60_000;
export const MAX_CALLS_BYTES = 1024 ** 3;

export const LOG_FILE = "log.jsonl";
export const MIC_FILE = "mic.pva";
export const MODEL_FILE = "model.pva";

/** Backup tools that follow the cache directory convention leave a folder with this file out. */
const CACHE_TAG =
  "Signature: 8a477f597d28d172789f06886806bc55\n# Recordings of voice calls, deleted after 7 days. Never back up or copy.\n";

export function callsDir(paseoHome: string): string {
  return path.join(paseoHome, "voice-calls");
}

/** The folder of a new call. Only its owner can read it. */
export async function createCallDir(
  paseoHome: string,
  callId: string,
  startedAt: Date,
): Promise<string> {
  const root = callsDir(paseoHome);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(root, "CACHEDIR.TAG"), CACHE_TAG, { mode: 0o600 });
  const stamp = startedAt.toISOString().slice(0, 19).replaceAll(":", "").replace("T", "-");
  const dir = path.join(root, `${stamp}-${callId}`);
  await fs.mkdir(dir, { mode: 0o700 });
  return dir;
}

interface StoredCall {
  dir: string;
  bytes: number;
  changedAt: number;
}

async function measure(dir: string): Promise<StoredCall> {
  const files = await fs.readdir(dir);
  const stats = await Promise.all(files.map((file) => fs.stat(path.join(dir, file))));
  return {
    dir,
    bytes: stats.reduce((sum, { size }) => sum + size, 0),
    // A call that just began has no file yet.
    changedAt: Math.max(
      files.length === 0 ? (await fs.stat(dir)).mtimeMs : 0,
      ...stats.map(({ mtimeMs }) => mtimeMs),
    ),
  };
}

/** Deletes what is too old or too much. A call that is still written is never deleted. */
export async function pruneCalls(
  paseoHome: string,
  options: { now?: number; maxBytes?: number } = {},
): Promise<number> {
  const { now = Date.now(), maxBytes = MAX_CALLS_BYTES } = options;
  const root = callsDir(paseoHome);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const calls = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => measure(path.join(root, name))),
  );
  calls.sort((a, b) => b.changedAt - a.changedAt);
  let kept = 0;
  let deleted = 0;
  for (const call of calls) {
    const isRunning = now - call.changedAt < 60_000;
    kept += call.bytes;
    if (isRunning || (now - call.changedAt < KEEP_CALLS_MS && kept <= maxBytes)) continue;
    kept -= call.bytes;
    await fs.rm(call.dir, { recursive: true, force: true });
    deleted += 1;
  }
  return deleted;
}

const FIRST_PRUNE_MS = 60_000;
const PRUNE_MS = 6 * 60 * 60_000;

/** Deletes old calls while the daemon runs, also when no new ones come. Returns how to stop. */
export function keepCallsShort(paseoHome: string, logger: pino.Logger): () => void {
  const prune = () => {
    pruneCalls(paseoHome).catch((error: unknown) =>
      logger.warn({ err: error }, "live_voice.old_calls_not_deleted"),
    );
  };
  const first = setTimeout(prune, FIRST_PRUNE_MS);
  const every = setInterval(prune, PRUNE_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
