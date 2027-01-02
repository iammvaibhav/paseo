import type { ExtractedChunk } from "./extract.js";
import type { TranscriptStamp } from "./sources.js";
import type { SqliteDatabase } from "./sqlite.js";

/** A chunk and its place in the agent's transcript, which stays the same as the transcript grows. */
export interface IndexedChunk extends ExtractedChunk {
  ord: number;
}

/** Text handed over in one batch, so taking a batch never holds up the daemon thread. */
const BATCH_CHARS = 128 * 1024;
const BATCH_TURNS = 100;

function inTransaction(db: SqliteDatabase, write: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Makes the index hold exactly `chunks` for the agent and returns the place of the first one that
 * changed. Everything before it stays as it is: full-text rows cost far more to write than to
 * compare, and a transcript nearly always only grows at its end.
 */
export function storeChunks(
  db: SqliteDatabase,
  agentId: string,
  chunks: readonly ExtractedChunk[],
  source: TranscriptStamp,
): number {
  let unchanged = 0;
  const outdated: unknown[] = [];
  // Chunks are only ever added at the end, so an agent's ids ascend with its `ord`.
  const stored = db.prepare("SELECT id, role, ts, text FROM chunk WHERE agent_id = ? ORDER BY id");
  for (const row of stored.iterate(agentId)) {
    const chunk = chunks[unchanged];
    if (
      outdated.length === 0 &&
      chunk !== undefined &&
      row.text === chunk.text &&
      row.role === chunk.role &&
      row.ts === chunk.ts
    ) {
      unchanged += 1;
    } else {
      outdated.push(row.id);
    }
  }

  inTransaction(db, () => {
    const remove = db.prepare("DELETE FROM chunk WHERE id = ?");
    for (const id of outdated) remove.run(id);
    const insert = db.prepare(
      "INSERT INTO chunk (agent_id, ord, role, ts, text) VALUES (?, ?, ?, ?, ?)",
    );
    for (let ord = unchanged; ord < chunks.length; ord += 1) {
      const chunk = chunks[ord]!;
      insert.run(agentId, ord, chunk.role, chunk.ts, chunk.text);
    }
    db.prepare(
      `INSERT INTO agent_index (agent_id, source_path, source_mtime_ms, chunk_count, indexed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         source_path = excluded.source_path,
         source_mtime_ms = excluded.source_mtime_ms,
         chunk_count = excluded.chunk_count,
         indexed_at = excluded.indexed_at`,
    ).run(agentId, source.path, source.mtimeMs, chunks.length, Date.now());
  });
  return unchanged;
}

export function removeAgents(db: SqliteDatabase, agentIds: readonly string[]): void {
  for (const agentId of agentIds) {
    inTransaction(db, () => {
      db.prepare("DELETE FROM chunk WHERE agent_id = ?").run(agentId);
      db.prepare("DELETE FROM agent_index WHERE agent_id = ?").run(agentId);
    });
  }
}

export function* readStoredChunks(db: SqliteDatabase, agentId: string): Generator<IndexedChunk> {
  const stored = db.prepare("SELECT ord, role, ts, text FROM chunk WHERE agent_id = ? ORDER BY id");
  for (const row of stored.iterate(agentId)) {
    yield {
      ord: Number(row.ord),
      role: String(row.role),
      ts: row.ts === null ? null : Number(row.ts),
      text: String(row.text),
    };
  }
}

/**
 * The prompts and replies of every turn that reaches `fromOrd` or lies after it, in batches of
 * whole turns. A turn starts at a prompt that follows a reply; prompts in a row belong together.
 */
export function* conversationBatches(
  chunks: Iterable<IndexedChunk>,
  fromOrd: number,
): Generator<IndexedChunk[]> {
  let batch: IndexedChunk[] = [];
  let batchTurns = 0;
  let batchChars = 0;
  let turn: IndexedChunk[] = [];
  for (const chunk of chunks) {
    if (chunk.role !== "user_message" && chunk.role !== "assistant_message") continue;
    if (chunk.role === "user_message" && turn.at(-1)?.role === "assistant_message") {
      // The turn runs up to this prompt, tool calls included.
      if (chunk.ord > fromOrd) {
        batch.push(...turn);
        batchTurns += 1;
        for (const { text } of turn) batchChars += text.length;
        if (batchTurns >= BATCH_TURNS || batchChars >= BATCH_CHARS) {
          yield batch;
          batch = [];
          batchTurns = 0;
          batchChars = 0;
        }
      }
      turn = [];
    }
    turn.push(chunk);
  }
  batch.push(...turn);
  if (batch.length > 0) yield batch;
}
