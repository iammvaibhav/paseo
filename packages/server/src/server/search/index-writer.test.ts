import { beforeEach, describe, expect, test } from "vitest";

import { TOOL_OUTPUT_MAX_CHARS, extractChunks, type ExtractedChunk } from "./extract.js";
import {
  conversationBatches,
  readStoredChunks,
  removeAgents,
  storeChunks,
} from "./index-writer.js";
import { TRANSCRIPT_INDEX_DDL } from "./schema.js";
import { tryLoadNodeSqlite, type SqliteDatabase } from "./sqlite.js";

const sqlite = await tryLoadNodeSqlite();
const source = { path: "/session.jsonl", mtimeMs: 1 };

function chunk(text: string, role = "assistant_message"): ExtractedChunk {
  return { role, ts: 5, text };
}

describe.skipIf(!sqlite)("transcript index writer", () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    db = new sqlite!.DatabaseSync(":memory:");
    db.exec(TRANSCRIPT_INDEX_DDL);
  });

  function hits(word: string): string[] {
    return db
      .prepare(
        "SELECT chunk.agent_id || ':' || chunk.ord AS hit FROM chunk_fts " +
          "JOIN chunk ON chunk.id = chunk_fts.rowid WHERE chunk_fts MATCH ? ORDER BY hit",
      )
      .all(word)
      .map((row) => String(row.hit));
  }

  function rowsWritten(write: () => void): number {
    const total = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const before = total();
    write();
    return total() - before;
  }

  /** The index must always equal one built from scratch, whatever it held before. */
  function expectSameAsRebuilt(agentId: string, chunks: ExtractedChunk[]): void {
    expect([...readStoredChunks(db, agentId)]).toEqual(
      chunks.map((entry, ord) => ({ ...entry, ord })),
    );
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)");
  }

  test("a long chat that grew by one reply is not written again", () => {
    const grow = (agentId: string, length: number) => {
      const chunks = Array.from({ length }, (_, index) => chunk(`entry ${index}`));
      storeChunks(db, agentId, chunks, source);
      const grown = [...chunks, chunk("newest zebra")];
      const written = rowsWritten(() => {
        expect(storeChunks(db, agentId, grown, source)).toBe(length);
      });
      expectSameAsRebuilt(agentId, grown);
      return written;
    };
    grow("short", 10);
    // The new row, plus the small share of index upkeep SQLite adds to every write.
    expect(grow("long", 3000)).toBeLessThan(200);
    expect(hits("zebra")).toEqual(["long:3000", "short:10"]);
  });

  test("a rewritten, shortened or emptied transcript replaces what no longer holds", () => {
    storeChunks(db, "other", [chunk("walrus stays")], source);
    storeChunks(db, "a", [chunk("one"), chunk("walrus"), chunk("three")], source);

    const rewritten = [chunk("one"), chunk("heron"), chunk("three"), chunk("four")];
    expect(storeChunks(db, "a", rewritten, source)).toBe(1);
    expectSameAsRebuilt("a", rewritten);
    expect(hits("walrus")).toEqual(["other:0"]);
    expect(hits("heron")).toEqual(["a:1"]);

    expect(storeChunks(db, "a", rewritten.slice(0, 2), source)).toBe(2);
    expectSameAsRebuilt("a", rewritten.slice(0, 2));
    expect(hits("four")).toEqual([]);

    const regrown = [chunk("one"), chunk("heron", "user_message"), chunk("five")];
    expect(storeChunks(db, "a", regrown, source)).toBe(1);
    expectSameAsRebuilt("a", regrown);

    expect(storeChunks(db, "a", [], source)).toBe(0);
    expect(hits("one")).toEqual([]);
    removeAgents(db, ["other"]);
    expect(hits("walrus")).toEqual([]);
    expect(db.prepare("SELECT agent_id FROM agent_index").all()).toEqual([{ agent_id: "a" }]);
  });

  test("text SQLite cannot store as is does not count as changed every time", () => {
    // The cut at the limit goes through the emoji.
    const output = `${"x".repeat(TOOL_OUTPUT_MAX_CHARS - 1)}😀 tail`;
    const chunks = extractChunks([
      {
        item: {
          type: "tool_call",
          callId: "1",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "printf 'a\0b'", output },
        },
      },
    ]);
    storeChunks(db, "a", chunks, source);
    expect(storeChunks(db, "a", chunks, source)).toBe(chunks.length);
  });
});

describe("conversationBatches", () => {
  const texts = (chunks: ExtractedChunk[], fromOrd: number) =>
    [
      ...conversationBatches(
        chunks.map((entry, ord) => ({ ...entry, ord })),
        fromOrd,
      ),
    ].map((batch) => batch.map((entry) => `${entry.ord}:${entry.text}`));

  const chat = [
    chunk("ask", "user_message"),
    chunk("more", "user_message"),
    chunk("bash", "tool_call"),
    chunk("done"),
    chunk("grep", "tool_call"),
    chunk("again", "user_message"),
    chunk("sure"),
  ];

  test("starts at the turn the change falls in, tool calls included", () => {
    const first = ["0:ask", "1:more", "3:done"];
    const second = ["5:again", "6:sure"];
    expect(texts(chat, 0)).toEqual([[...first, ...second]]);
    expect(texts(chat, 4)).toEqual([[...first, ...second]]);
    expect(texts(chat, 5)).toEqual([second]);
    expect(texts(chat, 6)).toEqual([second]);
  });

  test("a long conversation comes in batches of whole turns", () => {
    const long = Array.from({ length: 250 }, (_, index) => [
      chunk(`ask ${index}`, "user_message"),
      chunk(`reply ${index}`),
    ]).flat();
    const batches = texts(long, 0);
    expect(batches.map((batch) => batch.length)).toEqual([200, 200, 100]);
    expect(batches.flat()).toHaveLength(500);
  });
});
