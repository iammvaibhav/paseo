import { describe, expect, it } from "vitest";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { agentsPartOf } from "./state";

const ts = "2026-12-28T18:00:00Z";
const thread = (messages: Array<[string, string, string?]>, facts: Partial<DocThread> = {}) =>
  ({
    messages: messages.map(([author, body, kind]) => ({ author, body, ts, kind })),
    delivery: { state: "idle" },
    ...facts,
  }) as DocThread;

describe("agentsPartOf", () => {
  it("is the whole thread while the agent answers it", () => {
    const working = thread([["user", "Why?"]], { delivery: { state: "working" } });
    expect(agentsPartOf(working)).toEqual({ question: "Why?", isAnswering: true });
  });
  it("ends where the thread went to a fork", () => {
    const answered: Array<[string, string, string?]> = [
      ["user", "Why?"],
      ["agent", "Because."],
      ["user", "Really?", "fork"],
    ];
    const forkAtWork = { delivery: { state: "working" as const }, busy: true };
    expect(agentsPartOf(thread(answered, forkAtWork))).toEqual({
      question: "Why?",
      isAnswering: false,
    });
    const owed = answered.filter(([author]) => author === "user");
    expect(agentsPartOf(thread(owed, { busy: true })).isAnswering).toBe(true);
    expect(agentsPartOf(thread(owed, { busy: false })).isAnswering).toBe(false);
  });
});
