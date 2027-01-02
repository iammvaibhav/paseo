import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "pino";
import {
  DatabaseClosedError,
  type DaemonDatabase,
  type Migration,
} from "../../server/database/index.js";
import type { ProviderUsageHistory } from "../../server/messages.js";

export const localTokensMigration: Migration = {
  up(sql) {
    sql.exec(`CREATE TABLE plan_usage_files (
      file TEXT PRIMARY KEY, bytes INTEGER NOT NULL, modified REAL NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE plan_usage_calls (
      call TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, at INTEGER NOT NULL,
      input INTEGER NOT NULL, cached INTEGER NOT NULL, written INTEGER NOT NULL,
      output INTEGER NOT NULL, usd REAL
    ) WITHOUT ROWID;
    CREATE INDEX plan_usage_call_time ON plan_usage_calls(at);`);
  },
};

const usage = z.object({
  provider: z.enum(["anthropic", "openai-codex", "cursor", "grok-build"]),
  model: z.string(),
  responseId: z.string().optional(),
  usage: z.object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative(),
    cacheWrite: z.number().nonnegative(),
    cost: z.object({ total: z.number() }).optional(),
  }),
});
const envelope = { id: z.string().min(1), timestamp: z.string() };
const entrySchema = z.discriminatedUnion("type", [
  z.object({
    ...envelope,
    type: z.literal("message"),
    message: usage.extend({ role: z.literal("assistant"), timestamp: z.number().optional() }),
  }),
  usage.extend({ ...envelope, type: z.literal("model_usage") }),
]);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const usageKey = Buffer.from('"usage"');
const BLOCK = 512 * 1024;
const MAX_PASS_BYTES = 16 * 1024 * 1024;
const FIVE_MINUTES = 300_000;

type LocalCall = Omit<ProviderUsageHistory["tokens"][number], "host"> & {
  call: string;
  provider: string;
};
function localCall(line: Buffer, since: number): LocalCall | null {
  if (!line.includes(usageKey)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const entry = entrySchema.safeParse(raw).data;
  if (!entry) return null;
  const message = entry.type === "message" ? entry.message : entry;
  const at =
    typeof message.timestamp === "number" && message.timestamp > 0
      ? message.timestamp
      : Date.parse(entry.timestamp);
  const { input, output, cacheRead: cached, cacheWrite: write, cost } = message.usage;
  if (!Number.isFinite(at) || at < since || input + output + cached + write === 0) return null;
  // Forked transcripts copy entries. The same response is still one charge.
  const call = digest(`${message.provider}:${message.responseId || `${entry.id}:${at}`}`);
  return {
    call,
    at,
    model: message.model,
    provider: message.provider,
    input,
    output,
    cached,
    write,
    usd: cost?.total || null,
  };
}

async function* sessionFiles(dir: string): AsyncGenerator<string> {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* sessionFiles(path);
    else if (item.isFile() && item.name.endsWith(".jsonl")) yield path;
  }
}

// Checkpoint only complete lines, atomically with the calls they contain. The
// next read picks up a partially written tail. No transcript text goes to disk.
async function readBlock(
  database: DaemonDatabase,
  path: string,
  file: string,
  modified: number,
  offset: number,
  size: number,
  since: number,
) {
  const handle = await open(path, "r");
  const calls: LocalCall[] = [];
  const parts: Buffer[] = [];
  let cursor = offset,
    complete = offset;
  try {
    // An unusually long tool result may span blocks; finish that line before yielding.
    while (cursor < size && complete === offset) {
      const buffer = Buffer.allocUnsafe(Math.min(BLOCK, size - cursor));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const tail = chunk.subarray(start, end);
        const call = localCall(parts.length ? Buffer.concat([...parts, tail]) : tail, since);
        if (call) calls.push(call);
        parts.length = 0;
        start = end + 1;
        complete = cursor + start;
      }
      if (complete === offset) parts.push(chunk);
      cursor += bytesRead;
    }
  } finally {
    await handle.close();
  }
  database.write((sql) => {
    for (const row of calls)
      sql.run(
        `INSERT OR IGNORE INTO plan_usage_calls
      (call,provider,model,at,input,cached,written,output,usd) VALUES (?,?,?,?,?,?,?,?,?)`,
        row.call,
        row.provider,
        row.model,
        row.at,
        row.input,
        row.cached,
        row.write,
        row.output,
        row.usd,
      );
    sql.run(
      "INSERT OR REPLACE INTO plan_usage_files(file,bytes,modified) VALUES(?,?,?)",
      file,
      complete,
      modified,
    );
  });
  return complete;
}

async function* indexFiles(database: DaemonDatabase, root: string, since: number) {
  database.write((sql) => {
    sql.run("DELETE FROM plan_usage_calls WHERE at<?", since);
    sql.run("DELETE FROM plan_usage_files WHERE modified<?", since);
  });
  for await (const path of sessionFiles(root)) {
    const { mtimeMs, size, dev, ino } = await stat(path);
    yield 0;
    if (mtimeMs < since || !size) continue;
    const file = digest(`${path}:${dev}:${ino}`);
    const saved = database.read((sql) =>
      sql.get<{ bytes: number; modified: number }>(
        "SELECT bytes,modified FROM plan_usage_files WHERE file=?",
        file,
      ),
    );
    if (saved?.modified === mtimeMs && saved.bytes === size) continue;
    let offset = saved && saved.bytes < size ? saved.bytes : 0;
    while (offset < size) {
      const next = await readBlock(database, path, file, mtimeMs, offset, size, since);
      if (next === offset) break;
      yield next - offset;
      offset = next;
    }
  }
}

type Coverage = NonNullable<ProviderUsageHistory["readerTokens"]>;

/** The first history read starts one finite pass shared by all providers.
 * The sheet may close between reads. Finish in small slices without relying
 * on a visible client to request the next chunk of local transcripts. */
export class LocalTokenIndex {
  private pass?: AsyncGenerator<number>;
  private running?: Promise<Coverage>;
  private scannedAt = -Infinity;
  private continuation?: NodeJS.Timeout;
  constructor(
    private readonly database: DaemonDatabase,
    private readonly logger: Logger,
  ) {}

  refresh(root: string, now: number): Promise<Coverage> {
    if (this.running) return this.running;
    if (this.continuation) return Promise.resolve("indexing");
    if (now - this.scannedAt < FIVE_MINUTES) return Promise.resolve("included");
    this.pass ??= indexFiles(this.database, root, now - 62 * 86_400_000);
    this.running = this.advance(this.pass, now)
      .then((status) => {
        if (status === "indexing") {
          this.continuation = setTimeout(() => {
            this.continuation = undefined;
            void this.refresh(root, now).catch((err) => {
              if (!(err instanceof DatabaseClosedError)) {
                this.logger.warn({ err }, "Could not finish indexing local plan usage");
              }
            });
          }, 250);
          this.continuation.unref();
        }
        return status;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async advance(pass: AsyncGenerator<number>, now: number): Promise<Coverage> {
    const deadline = performance.now() + 200;
    let bytes = 0;
    try {
      do {
        const step = await pass.next();
        if (step.done) {
          this.pass = undefined;
          this.scannedAt = now;
          return "included";
        }
        bytes += step.value;
      } while (bytes < MAX_PASS_BYTES && performance.now() < deadline);
      return "indexing";
    } catch (error) {
      this.pass = undefined;
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "EACCES")
      )
        return "unavailable";
      throw error;
    }
  }
}
