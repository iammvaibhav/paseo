import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TokenStore } from "./site.ts";

/** Which Paseo agent made an artifact. The site has no field for this, so the bridge keeps it. */
export interface ArtifactLink {
  artifactId: string;
  agentId: string;
  agentName: string | null;
  serverId: string;
  host: string;
  workspaceId: string | null;
  /** The agent Vaibhav picked to answer instead of the one that made it. */
  answererId: string | null;
}

/** A `show_page` page he saved, and which version of it the artifact holds. */
export interface SavedPage {
  agentId: string;
  /** The same for every version the agent shows. */
  name: string;
  artifactId: string;
  version: string;
  shownAt: string;
}

const HANDLED_DAYS = 60;
/** Longer than a host sleeps. An id nobody has is not looked up forever. */
const WAITING_DAYS = 7;

export class BridgeStore implements TokenStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(dataDir, "bridge.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS links (
        artifact_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        agent_name TEXT,
        server_id TEXT NOT NULL,
        host TEXT NOT NULL,
        workspace_id TEXT,
        answerer_id TEXT
      );
      CREATE TABLE IF NOT EXISTS waiting_makers (
        artifact_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pages (
        agent_id TEXT NOT NULL,
        name TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        version TEXT NOT NULL,
        shown_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, name)
      );
      CREATE TABLE IF NOT EXISTS handled (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
    const cutoff = Date.now() - HANDLED_DAYS * 86_400_000;
    this.db.prepare("DELETE FROM handled WHERE at < ?").run(cutoff);
  }

  close(): void {
    this.db.close();
  }

  get(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row ? (row.value as string) : null;
  }

  set(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
  }

  link(artifactId: string): ArtifactLink | null {
    const row = this.db.prepare("SELECT * FROM links WHERE artifact_id = ?").get(artifactId);
    return row ? toLink(row) : null;
  }

  links(): Map<string, ArtifactLink> {
    const rows = this.db.prepare("SELECT * FROM links").all();
    return new Map(rows.map((row) => [row.artifact_id as string, toLink(row)]));
  }

  /** Keeps the first maker: another agent that edits an artifact does not take it over. */
  addLink(link: Omit<ArtifactLink, "answererId">): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO links (artifact_id, agent_id, agent_name, server_id, host, workspace_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        link.artifactId,
        link.agentId,
        link.agentName,
        link.serverId,
        link.host,
        link.workspaceId,
      );
    this.db.prepare("DELETE FROM waiting_makers WHERE artifact_id = ?").run(link.artifactId);
  }

  /** The agent that made an artifact but was not found in Paseo yet. */
  keepMaker(artifactId: string, agentId: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO waiting_makers (artifact_id, agent_id, at) VALUES (?, ?, ?)")
      .run(artifactId, agentId, Date.now());
  }

  /** Artifact id to agent id. */
  waitingMakers(): Map<string, string> {
    const cutoff = Date.now() - WAITING_DAYS * 86_400_000;
    this.db.prepare("DELETE FROM waiting_makers WHERE at < ?").run(cutoff);
    const rows = this.db.prepare("SELECT artifact_id, agent_id FROM waiting_makers").all();
    return new Map(rows.map((row) => [row.artifact_id as string, row.agent_id as string]));
  }

  setAnswerer(artifactId: string, agentId: string | null): void {
    this.db
      .prepare("UPDATE links SET answerer_id = ? WHERE artifact_id = ?")
      .run(agentId, artifactId);
  }

  savedPages(agentId: string): SavedPage[] {
    const rows = this.db.prepare("SELECT * FROM pages WHERE agent_id = ?").all(agentId);
    return rows.map((row) => ({
      agentId: row.agent_id as string,
      name: row.name as string,
      artifactId: row.artifact_id as string,
      version: row.version as string,
      shownAt: row.shown_at as string,
    }));
  }

  savePage(page: SavedPage): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pages (agent_id, name, artifact_id, version, shown_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(page.agentId, page.name, page.artifactId, page.version, page.shownAt);
  }

  isHandled(key: string): boolean {
    return this.db.prepare("SELECT 1 FROM handled WHERE key = ?").get(key) !== undefined;
  }

  markHandled(key: string): void {
    this.db.prepare("INSERT OR IGNORE INTO handled (key, at) VALUES (?, ?)").run(key, Date.now());
  }
}

function toLink(row: Record<string, unknown>): ArtifactLink {
  return {
    artifactId: row.artifact_id as string,
    agentId: row.agent_id as string,
    agentName: row.agent_name as string | null,
    serverId: row.server_id as string,
    host: row.host as string,
    workspaceId: row.workspace_id as string | null,
    answererId: row.answerer_id as string | null,
  };
}
