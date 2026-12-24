import { beforeEach, describe, expect, it } from "vitest";
import { keepsSummary, useThreadDrafts } from "./drafts";

const summary = { text: "- Keep ids", original: "- Keep ids", messages: 4, isOpen: true };

describe("keepsSummary", () => {
  it("never replaces a summary the user edited", () => {
    const edited = { ...summary, text: "- Keep ids, log repeats" };
    expect(keepsSummary(edited, 4)).toBe(true);
    expect(keepsSummary(edited, 6)).toBe(true);
  });

  it("writes a new one when an untouched summary misses later messages", () => {
    expect(keepsSummary(summary, 4)).toBe(true);
    expect(keepsSummary(summary, 6)).toBe(false);
    expect(keepsSummary(undefined, 4)).toBe(false);
  });
});

describe("useThreadDrafts", () => {
  beforeEach(() => useThreadDrafts.setState({ drafts: {} }));
  const { update } = useThreadDrafts.getState();
  const drafts = () => useThreadDrafts.getState().drafts;

  it("keeps the message and the summary of a thread apart", () => {
    update("t1", { summary });
    update("t1", { text: "one more thing" });
    update("t1", { text: "" });
    expect(drafts()).toEqual({ t1: { text: "", summary } });
    update("t1", { summary: undefined });
    expect(drafts()).toEqual({});
  });

  it("drops the oldest drafts first", () => {
    for (let index = 0; index < 101; index += 1) update(`t${index}`, { text: "x" });
    expect(Object.keys(drafts())).toHaveLength(100);
    expect(drafts().t0).toBeUndefined();
    expect(drafts().t100).toEqual({ text: "x" });
  });
});
