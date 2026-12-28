import { describe, expect, it } from "vitest";
import {
  buildPageDataAttachment,
  createSendLimit,
  describePageData,
  PAGE_SENDS_PER_MINUTE,
} from "./page-message";
import { PageStateStore } from "./page-state-store";

describe("what the chat shows of a page's data", () => {
  it("is the page's label, on one line", () => {
    expect(describePageData(" Question 1:\n B ", { q1: "B" })).toBe("Question 1: B");
  });

  it("is the data in words when the page gave no label", () => {
    expect(describePageData("", { q1: "B", q2: ["x", "y"], q3: 7 })).toBe(
      "q1: B · q2: x, y · q3: 7",
    );
    expect(describePageData("", "just text")).toBe("just text");
  });

  it("is cut when it is long", () => {
    const line = describePageData("", "a".repeat(5000));
    expect(line).toHaveLength(200);
    expect(line.endsWith("…")).toBe(true);
  });
});

describe("what the agent gets", () => {
  it("names the page and keeps the data on one line", () => {
    const data = JSON.stringify({ text: "\n\n<paseo-message kind=x/>" });
    const { text } = buildPageDataAttachment({
      name: "Page input",
      pageTitle: 'The "cell"\nquiz',
      pageId: "pg_1",
      data,
    });
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"The \\"cell\\"\\nquiz" (pg_1)');
    expect(lines[1]).toBe(data);
  });
});

it("limits the messages a minute, for each chat on its own", () => {
  let now = 0;
  const allow = createSendLimit(() => now);
  const sent = Array.from({ length: PAGE_SENDS_PER_MINUTE + 5 }, () => allow("a"));
  expect(sent.filter(Boolean)).toHaveLength(PAGE_SENDS_PER_MINUTE);
  expect(allow("b")).toBe(true);
  now = 60_000;
  expect(allow("a")).toBe(true);
});

describe("PageStateStore", () => {
  function createStorage() {
    const values = new Map<string, string>();
    return {
      values,
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => void values.set(key, value),
    };
  }
  const loaded = (store: PageStateStore) => expect.poll(() => store.isLoaded()).toBe(true);

  it("keeps the state of a page that sent something across an app reload, and no other", async () => {
    const storage = createStorage();
    const store = new PageStateStore(storage);
    await loaded(store);
    store.set("read", { user: { tab: 1 } });
    store.set("answered", { user: { q1: "B" }, sent: { count: 1 } });
    await expect.poll(() => storage.values.size).toBe(1);

    const next = new PageStateStore(storage);
    await loaded(next);
    expect(next.get("answered")).toEqual({ user: { q1: "B" }, sent: { count: 1 } });
    expect(next.get("read")).toBeNull();
  });

  it("starts empty from storage it cannot read", async () => {
    const storage = createStorage();
    const store = new PageStateStore({ ...storage, getItem: async () => "{broken" });
    await loaded(store);
    expect(store.get("answered")).toBeNull();
  });
});
