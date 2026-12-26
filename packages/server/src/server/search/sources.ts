import { stat } from "node:fs/promises";
import type { Logger } from "pino";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import {
  supportsDiskTimeline,
  tryReadProviderTimelineFromDisk,
} from "../agent/provider-disk-history.js";
import { resolveGrokUpdatesPath } from "../agent/providers/grok-history.js";
import type { ExtractableTimelineEntry } from "./extract.js";

/**
 * Where one stored agent's indexable transcript lives and the clock the index keys it on. A
 * missing file keys on the record's own clock, so a transcript that is gone stays a cached miss
 * until the record changes or the file appears.
 */
export interface TranscriptStamp {
  path: string | null;
  mtimeMs: number;
}

/** A `stat`, never a read: the sweep compares this against the index before reading anything. */
export async function stampTranscriptSource(record: StoredAgentRecord): Promise<TranscriptStamp> {
  const path = nativeHandlePath(record) ?? grokPath(record);
  return { path, mtimeMs: await statMtime(path, record) };
}

/**
 * Read the indexable transcript for one stored agent. Native harness files
 * (omp/claude/grok) are the source of truth. Agents whose provider keeps no
 * readable local file are not indexable: Paseo's own agent-timelines JSON
 * store was removed when timelines returned to runtime memory, so there is no
 * second source to fall back to.
 */
export async function readTranscriptEntries(
  record: StoredAgentRecord,
  logger: Logger,
): Promise<ExtractableTimelineEntry[] | null> {
  const sessionId = record.persistence?.sessionId;
  if (!sessionId || !supportsDiskTimeline(record.provider)) {
    return null;
  }
  const nativeHandle = nativeHandlePath(record);
  const imported = await tryReadProviderTimelineFromDisk(
    {
      provider: record.provider,
      cwd: record.cwd,
      sessionId,
      ...(nativeHandle ? { nativeHandle } : {}),
    },
    { logger },
  );
  if (!imported || imported.length === 0) {
    return null;
  }
  return imported.map((entry) => ({
    item: entry.item,
    timestamp: entry.timestamp,
  }));
}

function nativeHandlePath(record: StoredAgentRecord): string | null {
  const handle = record.persistence?.nativeHandle;
  if (typeof handle !== "string") return null;
  const trimmed = handle.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function grokPath(record: StoredAgentRecord): string | null {
  if (record.provider !== "grok") return null;
  const sessionId = record.persistence?.sessionId;
  if (!sessionId) return null;
  return resolveGrokUpdatesPath({ cwd: record.cwd, sessionId });
}

async function statMtime(path: string | null, record: StoredAgentRecord): Promise<number> {
  if (path) {
    try {
      const info = await stat(path);
      return Math.trunc(info.mtimeMs);
    } catch {
      // Fall through to the record clock — missing files still need a
      // stable signal so the sweep does not re-read them on every pass.
    }
  }
  const updated = Date.parse(record.updatedAt);
  return Number.isFinite(updated) ? updated : 0;
}
