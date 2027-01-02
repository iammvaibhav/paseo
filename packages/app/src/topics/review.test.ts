import { describe, expect, it } from "vitest";
import { NO_FILTERS } from "./model";
import { decisionOrder, nextDecision } from "./review";
import type { Topic } from "./types";

function makeTopic(id: string, patch: Partial<Topic> = {}): Topic {
  const owner = {
    agentId: "agent",
    serverId: "host",
    name: "Owner",
    project: "Paseo",
    host: "Dev",
  };
  return {
    id,
    owner,
    agents: [owner],
    title: id,
    state: "needs_you",
    revision: 1,
    line: "Decide",
    priority: "normal",
    date: null,
    rank: null,
    facts: [],
    sources: [],
    createdAt: "2027-01-01",
    updatedAt: "2027-01-01",
    proposal: null,
    outcomes: [],
    delivery: null,
    aliases: [],
    ...patch,
  };
}

describe("reviewing topics", () => {
  it("follows custom order within the visible list, including filters and priority", () => {
    const all = [
      makeTopic("Phone 1"),
      makeTopic("Phone 2", { rank: 1, priority: "high" }),
      makeTopic("Phone 3", { rank: 0, priority: "high" }),
      makeTopic("Mac", { rank: 2 }),
      makeTopic("Phone 4", { state: "working" }),
    ];
    expect(decisionOrder(all, "phone", NO_FILTERS)).toEqual(["Phone 3", "Phone 2", "Phone 1"]);
  });
  it("skips withdrawn requests and wraps when beginning in the middle", () => {
    expect(nextDecision(["a", "b", "c", "d"], "b", ["a", "d"])).toBe("d");
    expect(nextDecision(["a", "b", "c"], "c", ["b"])).toBe("b");
  });
  it("does not advance on a replacement question or a topic outside the decision list", () => {
    expect(nextDecision(["a", "b"], "a", ["a", "b"])).toBeUndefined();
    expect(nextDecision(["a", "b"], "other", ["b"])).toBeUndefined();
  });
  it("finishes only when nothing still needs attention", () => {
    expect(nextDecision(["a"], "a", [])).toBeNull();
    expect(nextDecision(["a"], "a", ["new"])).toBe("new");
  });
});
