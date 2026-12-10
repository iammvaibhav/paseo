import { mkdir } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import { extractChunks, type ExtractedChunk } from "./extract.js";
import { toFtsQueries } from "./fts-query.js";
import { TRANSCRIPT_INDEX_DDL, TRANSCRIPT_INDEX_SCHEMA_VERSION } from "./schema.js";
import { tryLoadNodeSqlite, type SqliteDatabase } from "./sqlite.js";
import { readTranscriptEntries, stampTranscriptSource } from "./sources.js";

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const FTS_CANDIDATE_LIMIT = 3000;

export interface TranscriptHit {
  agentId: string;
  rank: number;
  snippet: string;
}

/** An agent whose transcript was (re)indexed, with every chunk in order. */
export type IndexedAgentListener = (agentId: string, chunks: readonly ExtractedChunk[]) => void;

export interface TranscriptSearchServiceOptions {
  paseoHome: string;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Called after an agent is (re)indexed, off the request path (memory push). */
  onIndexed?: IndexedAgentListener;
}

/**
 * Daemon-owned FTS5 index of agent transcripts. Missing sqlite, a corrupt
 * file, or an FTS5-less build all degrade to "no transcript hits" — History
 * still ranks titles the way it does today.
 */
export class TranscriptSearchService {
  private db: SqliteDatabase;
  private readonly agentStorage: AgentStorage;
  private readonly logger: Logger;
  private readonly onIndexed: IndexedAgentListener | undefined;
  private readonly pending = new Set<string>();
  private draining = false;
  private sweeping: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  private constructor(
    db: SqliteDatabase,
    options: Omit<TranscriptSearchServiceOptions, "paseoHome">,
  ) {
    this.db = db;
    this.agentStorage = options.agentStorage;
    this.logger = options.logger;
    this.onIndexed = options.onIndexed;
  }

  static async tryCreate(
    options: TranscriptSearchServiceOptions,
  ): Promise<TranscriptSearchService | null> {
    const sqlite = await tryLoadNodeSqlite();
    if (!sqlite) {
      options.logger.info("node:sqlite unavailable; History search stays metadata-only");
      return null;
    }

    const directory = path.join(options.paseoHome, "search");
    await mkdir(directory, { recursive: true });
    const dbPath = path.join(directory, "transcripts.db");

    let db: SqliteDatabase | undefined;
    try {
      db = new sqlite.DatabaseSync(dbPath);
      ensureSchema(db);
    } catch (error) {
      options.logger.warn({ err: error, dbPath }, "Transcript index unusable; rebuilding");
      try {
        db?.close();
      } catch {
        // ignore close of a half-open handle
      }
      try {
        unlinkSync(dbPath);
      } catch {
        // ignore missing
      }
      try {
        db = new sqlite.DatabaseSync(dbPath);
        ensureSchema(db);
      } catch (rebuildError) {
        options.logger.warn(
          { err: rebuildError },
          "Failed to open transcript index; History search stays metadata-only",
        );
        return null;
      }
    }

    if (!db) return null;
    return new TranscriptSearchService(db, options);
  }

  /**
   * Sweeps once now, then again SWEEP_INTERVAL_MS after each sweep ends. Timers keep counting
   * while a laptop sleeps, so every dark wake finds the next sweep due; chaining the timer off the
   * end of a sweep, instead of a fixed interval, means a sweep the sleep froze is never joined
   * by another.
   */
  start(): void {
    this.runScheduledSweep("Transcript index boot reconcile failed");
  }

  private runScheduledSweep(failureMessage: string): void {
    void this.reconcile()
      .catch((error) => {
        this.logger.warn({ err: error }, failureMessage);
      })
      .finally(() => {
        if (this.stopped) return;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.runScheduledSweep("Transcript index sweep failed");
        }, SWEEP_INTERVAL_MS);
        this.timer.unref();
      });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  scheduleReindex(agentId: string): void {
    if (this.stopped) return;
    this.pending.add(agentId);
    void this.drain();
  }

  /**
   * One hit per agent, best first: agents whose transcript holds the exact
   * phrase, then the words near each other, then the words anywhere in one
   * chunk; bm25 orders each group. `rank` is the agent's best bm25 in its group.
   */
  search(query: string): TranscriptHit[] {
    const hits = new Map<string, TranscriptHit>();
    for (const match of toFtsQueries(query)) {
      let rows: Record<string, unknown>[];
      try {
        rows = this.db
          .prepare(
            `SELECT chunk.agent_id AS agent_id,
                    bm25(chunk_fts) AS rank,
                    snippet(chunk_fts, 0, '', '', '…', 16) AS snippet
             FROM chunk_fts
             JOIN chunk ON chunk.id = chunk_fts.rowid
             WHERE chunk_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
          )
          .all(match, FTS_CANDIDATE_LIMIT);
      } catch (error) {
        this.logger.debug({ err: error, query, match }, "Transcript FTS query failed");
        continue;
      }
      for (const row of rows) {
        const agentId = typeof row.agent_id === "string" ? row.agent_id : "";
        if (!agentId || hits.has(agentId)) continue;
        const rank = typeof row.rank === "number" ? row.rank : Number(row.rank);
        const snippet =
          typeof row.snippet === "string" ? row.snippet.replace(/\s+/g, " ").trim() : "";
        hits.set(agentId, {
          agentId,
          rank: Number.isFinite(rank) ? rank : 0,
          snippet,
        });
      }
    }
    return [...hits.values()];
  }

  private async drain(): Promise<void> {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      while (this.pending.size > 0 && !this.stopped) {
        const agentId = this.pending.values().next().value as string;
        this.pending.delete(agentId);
        const record = await this.agentStorage.get(agentId);
        if (!record) {
          this.deleteAgent(agentId);
          continue;
        }
        await this.indexAgent(record, { force: true });
      }
    } finally {
      this.draining = false;
    }
  }

  /** At most one sweep runs at a time; a caller arriving mid-sweep shares it. */
  reconcile(): Promise<void> {
    if (!this.sweeping) {
      this.sweeping = this.sweep().finally(() => {
        this.sweeping = null;
      });
    }
    return this.sweeping;
  }

  private async sweep(): Promise<void> {
    if (this.stopped) return;
    const records = await this.agentStorage.listAll();
    const live = new Set(records.map((record) => record.id));
    for (const record of records) {
      if (this.stopped) return;
      await this.indexAgent(record, { force: false });
    }
    this.pruneMissing(live);
  }

  /**
   * The sweep only stats the transcript; it reads and parses it only when the stamp differs from
   * the indexed one. Reading every transcript to learn its mtime cost the Mac daemon about 34 s of
   * CPU per sweep (470 MB of OMP sessions).
   */
  private async indexAgent(record: StoredAgentRecord, options: { force: boolean }): Promise<void> {
    const stamp = await stampTranscriptSource(record);
    if (this.stopped) return;
    if (!options.force) {
      const previous = this.db
        .prepare("SELECT source_mtime_ms FROM agent_index WHERE agent_id = ?")
        .get(record.id);
      const previousMtime =
        typeof previous?.source_mtime_ms === "number"
          ? previous.source_mtime_ms
          : Number(previous?.source_mtime_ms);
      if (Number.isFinite(previousMtime) && previousMtime === stamp.mtimeMs) {
        return;
      }
    }

    const entries = await readTranscriptEntries(record, this.logger);
    // stop() closes the database while the transcript is being read.
    if (this.stopped) return;
    const chunks = entries ? extractChunks(entries) : [];
    this.replaceAgentChunks(record.id, chunks, entries ? stamp.path : null, stamp.mtimeMs);
    this.notifyIndexed(record.id, chunks);
  }

  private notifyIndexed(agentId: string, chunks: readonly ExtractedChunk[]): void {
    try {
      this.onIndexed?.(agentId, chunks);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Transcript index listener failed");
    }
  }

  /**
   * Hand every already-indexed agent's chunks to the listener, without re-reading
   * transcripts. Used once per host to offer its whole history to fleet-memory.
   */
  replayIndexed(): number {
    const agents = this.db.prepare("SELECT agent_id FROM agent_index").all();
    const chunkStmt = this.db.prepare(
      "SELECT role, ts, text FROM chunk WHERE agent_id = ? ORDER BY ord",
    );
    for (const row of agents) {
      const agentId = String(row.agent_id);
      const chunks = chunkStmt.all(agentId).map((c) => ({
        role: String(c.role),
        ts: c.ts === null || c.ts === undefined ? null : Number(c.ts),
        text: String(c.text),
      }));
      this.notifyIndexed(agentId, chunks);
    }
    return agents.length;
  }

  private replaceAgentChunks(
    agentId: string,
    chunks: ReturnType<typeof extractChunks>,
    sourcePath: string | null,
    mtimeMs: number,
  ): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM chunk WHERE agent_id = ?").run(agentId);
      const insert = this.db.prepare(
        "INSERT INTO chunk (agent_id, ord, role, ts, text) VALUES (?, ?, ?, ?, ?)",
      );
      for (let ord = 0; ord < chunks.length; ord += 1) {
        const chunk = chunks[ord]!;
        insert.run(agentId, ord, chunk.role, chunk.ts, chunk.text);
      }
      this.db
        .prepare(
          `INSERT INTO agent_index (agent_id, source_path, source_mtime_ms, chunk_count, indexed_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             source_path = excluded.source_path,
             source_mtime_ms = excluded.source_mtime_ms,
             chunk_count = excluded.chunk_count,
             indexed_at = excluded.indexed_at`,
        )
        .run(agentId, sourcePath, mtimeMs, chunks.length, Date.now());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private deleteAgent(agentId: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM chunk WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM agent_index WHERE agent_id = ?").run(agentId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.logger.debug({ err: error, agentId }, "Failed to drop agent from transcript index");
    }
  }

  private pruneMissing(live: ReadonlySet<string>): void {
    const indexed = this.db.prepare("SELECT agent_id FROM agent_index").all();
    for (const row of indexed) {
      const agentId = typeof row.agent_id === "string" ? row.agent_id : "";
      if (agentId && !live.has(agentId)) {
        this.deleteAgent(agentId);
      }
    }
  }
}

function ensureSchema(db: SqliteDatabase): void {
  db.exec(TRANSCRIPT_INDEX_DDL);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const version = typeof row?.value === "string" ? row.value : null;
  if (version === TRANSCRIPT_INDEX_SCHEMA_VERSION) return;
  if (version !== null) {
    throw new Error(`transcript index schema ${version} != ${TRANSCRIPT_INDEX_SCHEMA_VERSION}`);
  }
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(
    TRANSCRIPT_INDEX_SCHEMA_VERSION,
  );
}

export async function createTranscriptSearchService(
  options: TranscriptSearchServiceOptions,
): Promise<TranscriptSearchService | null> {
  return TranscriptSearchService.tryCreate(options);
}
