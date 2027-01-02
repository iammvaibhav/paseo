import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PaseoToolResult } from "../agent/tools/types.js";
import { PAGE_PART_BYTES, PageStore } from "./page-store.js";
import { PAGE_FILE_MAX_BYTES, registerPageTools } from "./tools.js";

type Handler = (input: unknown) => Promise<PaseoToolResult>;

describe("show_page", () => {
  let dir: string;
  let store: PageStore;
  let showPage: Handler;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "page-tools-"));
    store = new PageStore(path.join(dir, "home"));
    const handlers = new Map<string, Handler>();
    registerPageTools({
      registerTool: (name, _config, handler) => handlers.set(name, handler as Handler),
      previewBrowser: { capture: async () => ({ kind: "failed", message: "unused" }) },
      pageStore: store,
      resolveCallerCwd: () => dir,
    });
    showPage = handlers.get("show_page")!;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("publishes a file by path and returns an id whose content outlives the file", async () => {
    const html = "<div class='p-card'>hello</div>";
    await writeFile(path.join(dir, "page.html"), html);

    const result = await showPage({ title: "Hello", path: "page.html" });

    const text = result.content.map((block) => block.text ?? "").join(" ");
    const pageId = /pg_[0-9a-f]{24}/.exec(text)?.[0];
    expect(result.isError).toBeUndefined();
    expect(pageId).toBeDefined();
    await rm(path.join(dir, "page.html"));
    expect(await store.get(pageId!)).toBe(html);
  });

  it("rejects a file or html that holds no markup", async () => {
    await writeFile(path.join(dir, "notes.txt"), "just text");

    const fromFile = await showPage({ title: "x", path: "notes.txt" });
    const fromShell = await showPage({ title: "x", html: "$(cat /tmp/page.html)" });

    expect(fromFile.isError).toBe(true);
    expect(fromShell.isError).toBe(true);
  });

  it("takes a file far over the limit for html, and refuses one over its own", async () => {
    const file = path.join(dir, "film.html");
    await writeFile(file, "<p>film</p>");
    await truncate(file, PAGE_FILE_MAX_BYTES);
    expect((await showPage({ title: "x", path: "film.html" })).isError).toBeUndefined();
    await truncate(file, PAGE_FILE_MAX_BYTES + 1);
    const refused = await showPage({ title: "x", path: "film.html" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("up to 25 MB");
  });

  it("returns the read error for a missing file", async () => {
    const result = await showPage({ title: "x", path: "missing.html" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("missing.html");
  });
});

describe("PageStore", () => {
  it("gives a page in parts that add up to it, cutting no character in two", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "page-store-"));
    try {
      const store = new PageStore(dir);
      // Characters of one to four bytes, shifted so that the cuts fall at every place in them.
      for (const shift of ["", "a", "aa", "aaa"]) {
        const html = `${shift}${"é€😀x".repeat(120_000)}`;
        const id = await store.save(html);
        const parts: string[] = [];
        let offset: number | null = 0;
        while (offset !== null) {
          const part = await store.getPart(id, offset);
          expect(Buffer.byteLength(part!.html)).toBeLessThanOrEqual(PAGE_PART_BYTES);
          parts.push(part!.html);
          offset = part!.nextOffset;
        }
        expect(parts.length).toBeGreaterThan(2);
        expect(parts.join("") === html).toBe(true);
      }
      expect(await store.getPart(`pg_${"0".repeat(24)}`, 0)).toBeNull();
      expect(await store.getPart("../../etc/passwd", 0)).toBeNull();
      const id = await store.save("<p>x</p>");
      expect(await store.getPart(id, 0)).toEqual({ html: "<p>x</p>", nextOffset: null });
      expect(await store.getPart(id, 99)).toEqual({ html: "", nextOffset: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("refuses ids that are not page ids", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "page-store-"));
    try {
      const store = new PageStore(dir);
      expect(await store.get("../../etc/passwd")).toBeNull();
      expect(await store.get(`pg_${"0".repeat(24)}`)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
