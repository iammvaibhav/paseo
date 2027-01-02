import { mkdir } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import { toFtsQueries } from "./fts-query.js";
import type { IndexedChunk } from "./index-writer.js";
import { TranscriptIndexer } from "./indexer.js";
import { TRANSCRIPT_INDEX_DDL, TRANSCRIPT_INDEX_SCHEMA_VERSION } from "./schema.js";
import { tryLoadNodeSqlite, type SqliteDatabase } from "./sqlite.js";
import { stampTranscriptSource } from "./sources.js";

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const FTS_CANDIDATE_LIMIT = 3000;

export interface TranscriptHit {
  agentId: string;
  rank: number;
  snippet: string;
}

/** Takes the conversations of indexed agents: their prompts and replies, no tool output. */
export interface ConversationListener<Source = unknown> {
  /** What the listener keeps about the agent beside its conversation. Null: it wants none of it. */
  describe(record: StoredAgentRecord): Promise<Source | null>;
  /**
   * Whole turns in order, in one or more batches per indexing run: the turns that changed, or
   * every turn when `source` is not what this daemon run last handed over for the agent.
   */
  receive(source: Source, chunks: readonly IndexedChunk[]): void;
}

export interface TranscriptSearchServiceOptions<Source = unknown> {
  paseoHome: string;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Told after an agent is (re)indexed, off the request path (memory push). */
  listener?: ConversationListener<Source>;
}

/**
 * Daemon-owned FTS5 index of agent transcripts. This class decides what to index and searches;
 * TranscriptIndexer reads the transcripts and is the only writer. Missing sqlite, a corrupt
 * file, or an FTS5-less build all degrade to "no transcript hits" — History
 * still ranks titles the way it does today.
 */
export class TranscriptSearchService {
  private db: SqliteDatabase;
  private readonly agentStorage: AgentStorage;
  private readonly logger: Logger;
  private readonly listener: ConversationListener | undefined;
  private readonly indexer: TranscriptIndexer;
  /** The source, encoded, that the listener last got an agent's whole conversation with. */
  private readonly handedOverAs = new Map<string, string>();
  private readonly pending = new Set<string>();
  private draining = false;
  private sweeping: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  private constructor(
    db: SqliteDatabase,
    dbPath: string,
    options: Omit<TranscriptSearchServiceOptions, "paseoHome">,
  ) {
    this.db = db;
    this.indexer = new TranscriptIndexer(dbPath, options.logger);
    this.agentStorage = options.agentStorage;
    this.logger = options.logger;
    this.listener = options.listener;
  }

  static async tryCreate<Source>(
    options: TranscriptSearchServiceOptions<Source>,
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
    return new TranscriptSearchService(db, dbPath, options as TranscriptSearchServiceOptions);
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

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.indexer.stop();
    this.db.close();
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
        await this.reindex(agentId);
      }
    } finally {
      this.draining = false;
    }
  }

  private async reindex(agentId: string): Promise<void> {
    try {
      const record = await this.agentStorage.get(agentId);
      if (record) await this.indexAgent(record, { force: true });
      else await this.removeAgents([agentId]);
    } catch (error) {
      if (this.stopped) return;
      this.logger.warn({ err: error, agentId }, "Transcript reindex failed");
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
    const records = await this.agentStorage.readFleetInventory();
    const live = new Set(records.map((record) => record.id));
    for (const record of records) {
      if (this.stopped) return;
      await this.indexAgent(record, { force: false });
    }
    if (this.stopped) return;
    await this.removeAgents(this.indexedAgentIds().filter((agentId) => !live.has(agentId)));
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

    const source = await this.describe(record);
    if (this.stopped) return;
    const encoded = JSON.stringify(source);
    const handedOver = this.handedOverAs.get(record.id) === encoded ? "changed" : "all";
    // Forgotten until the job is through: a listener that missed a part gets everything next time.
    this.handedOverAs.delete(record.id);
    await this.indexer.run(
      { kind: "index", record, stamp, handOver: source === null ? "none" : handedOver },
      (chunks) => this.listener?.receive(source, chunks),
    );
    if (source !== null) this.handedOverAs.set(record.id, encoded);
  }

  private async describe(record: StoredAgentRecord): Promise<unknown> {
    try {
      return (await this.listener?.describe(record)) ?? null;
    } catch (error) {
      this.logger.warn({ err: error, agentId: record.id }, "Transcript index listener failed");
      return null;
    }
  }

  /**
   * Hand every already-indexed agent's conversation to the listener, without re-reading
   * transcripts. Used once per host to offer its whole history to fleet-memory.
   */
  async handOverAll(): Promise<number> {
    const agentIds = this.indexedAgentIds();
    for (const agentId of agentIds) {
      const record = await this.agentStorage.get(agentId);
      const source = record && (await this.describe(record));
      if (source === null) continue;
      await this.indexer.run({ kind: "hand-over", agentId }, (chunks) =>
        this.listener?.receive(source, chunks),
      );
    }
    return agentIds.length;
  }

  private indexedAgentIds(): string[] {
    const rows = this.db.prepare("SELECT agent_id FROM agent_index").all();
    return rows.map((row) => String(row.agent_id));
  }

  private async removeAgents(agentIds: string[]): Promise<void> {
    if (agentIds.length === 0) return;
    for (const agentId of agentIds) this.handedOverAs.delete(agentId);
    await this.indexer.run({ kind: "remove", agentIds });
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

export async function createTranscriptSearchService<Source>(
  options: TranscriptSearchServiceOptions<Source>,
): Promise<TranscriptSearchService | null> {
  return TranscriptSearchService.tryCreate(options);
}
