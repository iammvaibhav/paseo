import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { readImportedStore } from "./read-imported-store.mjs";

/**
 * Every stored agent record of a Paseo home, parsed: the `agents` table of `paseo.db` once the
 * daemon has imported its JSON, otherwise the legacy JSON files under `agents/`. Records that do
 * not parse are skipped.
 */
export function readStoredAgentRecords(home) {
  const stored = readImportedStore(join(home, "paseo.db"), "agent_storage_meta", (database) => {
    const records = [];
    for (const row of database.prepare("SELECT record_json FROM agents").iterate()) {
      const record = parseRecord(row.record_json);
      if (record) records.push(record);
    }
    return records;
  });
  return stored ?? readLegacyAgentFiles(join(home, "agents"));
}

function readLegacyAgentFiles(directory) {
  if (!existsSync(directory)) return [];
  const records = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      records.push(...readLegacyAgentFiles(path));
      continue;
    }
    if (!name.endsWith(".json")) continue;
    const record = parseRecord(readFileSync(path, "utf8"));
    if (record) records.push(record);
  }
  return records;
}

function parseRecord(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
