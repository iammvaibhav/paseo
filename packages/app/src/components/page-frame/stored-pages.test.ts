import { describe, expect, it, vi } from "vitest";
import { StoredPages } from "./stored-pages";

describe("StoredPages", () => {
  it("downloads a page once, also for a second reader while it is loading", async () => {
    const pages = new StoredPages();
    const { promise, resolve } = Promise.withResolvers<string>();
    const fetch = vi.fn(() => promise);
    const both = [pages.load("a", fetch), pages.load("a", fetch)];
    resolve("<p>film</p>");
    expect(await Promise.all(both)).toEqual(["<p>film</p>", "<p>film</p>"]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(pages.get("a")).toBe("<p>film</p>");
  });

  it("tries again after a download failed", async () => {
    const pages = new StoredPages();
    await expect(pages.load("a", async () => Promise.reject(new Error("offline")))).rejects.toThrow(
      "offline",
    );
    expect(await pages.load("a", async () => "ok")).toBe("ok");
  });

  it("drops the pages used longest ago when they get too big together, never the newest", async () => {
    const pages = new StoredPages(10);
    await pages.load("a", async () => "aaaa");
    await pages.load("b", async () => "bbbb");
    pages.get("a");
    await pages.load("c", async () => "cccc");
    expect([pages.get("a"), pages.get("b"), pages.get("c")]).toEqual(["aaaa", undefined, "cccc"]);
    await pages.load("film", async () => "f".repeat(50));
    expect([pages.get("a"), pages.get("c")]).toEqual([undefined, undefined]);
    expect(pages.get("film")).toHaveLength(50);
  });
});
