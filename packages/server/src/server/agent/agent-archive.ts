import type { StoredAgentRecord } from "./agent-storage.js";

export type ArchivedStoredAgentRecord = StoredAgentRecord & { archivedAt: string };

interface BuildArchivedAgentRecordOptions {
  archivedAt: string;
  /** When this archive happened. Re-archiving keeps the original archivedAt but still records it. */
  updatedAt: string;
  /** Queued message IDs admitted before this archive whose durable clear is pending. */
  archivedQueueIds?: readonly string[];
}

export function buildArchivedAgentRecord(
  record: StoredAgentRecord,
  options: BuildArchivedAgentRecordOptions,
): ArchivedStoredAgentRecord {
  const archivedQueueIds = Array.from(
    new Set([...(record.archivedQueueIds ?? []), ...(options.archivedQueueIds ?? [])]),
  );
  return {
    ...record,
    archivedAt: options.archivedAt,
    ...(archivedQueueIds.length ? { archivedQueueIds } : {}),
    updatedAt: latestTimestamp(record.updatedAt, options.updatedAt),
    lastStatus: normalizeArchivedStatus(record.lastStatus),
    // An archived agent owes no resume, and startup does not read it to say so.
    ...(record.resumeOnStartup ? { resumeOnStartup: false } : {}),
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  };
}

// Archiving is the agent's latest change. An earlier archive time (an original archive put back
// after a failed unarchive) keeps the newer updatedAt, since clients drop an agent update that is
// older than the one they hold.
function latestTimestamp(current: string, archiveTime: string): string {
  return Date.parse(archiveTime) > Date.parse(current) ? archiveTime : current;
}

function normalizeArchivedStatus(
  _status: StoredAgentRecord["lastStatus"],
): StoredAgentRecord["lastStatus"] {
  // An archived record is terminal by definition: it must never keep a busy
  // (running/initializing) classification alive, nor an error/needs-you one
  // — "closed" is the truthful status of an agent that left the directory.
  return "closed";
}
