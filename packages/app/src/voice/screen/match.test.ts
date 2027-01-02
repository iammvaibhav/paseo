import { describe, expect, it } from "vitest";
import { matchAgent, matchTab, type AgentCandidate, type TabCandidate } from "./match";

function agent(id: string, name: string, over: Partial<AgentCandidate> = {}): AgentCandidate {
  return {
    serverId: "prod",
    id,
    name,
    about: "",
    project: "paseo",
    host: "prod",
    status: "idle",
    archived: false,
    activityAt: 0,
    talkedTo: false,
    mention: null,
    ...over,
  };
}

const AGENTS = [
  agent("wren", "Wren", { host: "prod", activityAt: 5 }),
  agent("voice", "Live voice sidekick", { about: "Gemini Live in the composer", activityAt: 4 }),
  agent("deploy", "Fleet deploy", { status: "running", activityAt: 3 }),
  agent("bill-a", "AWS billing audit", { activityAt: 2 }),
  agent("bill-b", "Billing alerts", { activityAt: 1 }),
  agent("old", "Old payments work", { archived: true }),
];

function agentIds(query: Parameters<typeof matchAgent>[0], current: string | null = null) {
  const match = matchAgent(query, AGENTS, current);
  if (match.kind === "none") return [];
  return match.kind === "one" ? match.item.id : match.items.map((item) => item.id);
}

describe("matchAgent", () => {
  it("opens Guru without reordering the caller's agents", () => {
    const guru = agent("g", "Guru", { activityAt: 8 });
    const agents = Object.freeze([agent("a", "Other"), guru]);
    expect(matchAgent({ name: "Guru" }, agents, "a")).toEqual({ kind: "one", item: guru });
  });

  it.each([
    ["Wren", "wren"],
    ["Ren", "wren"],
    ["Rain", "wren"],
    ["the voice agent", "voice"],
    ["Gemini composer", "voice"],
    ["deploy", "deploy"],
    ["aws billing", "bill-a"],
  ])("opens the agent called %j", (name, id) => {
    expect(agentIds({ name })).toBe(id);
  });

  it("offers the ones that fit about as well, and nothing for an unknown name", () => {
    expect(agentIds({ name: "billing" })).toEqual(["bill-a", "bill-b"]);
    expect(agentIds({ name: "kubernetes" })).toEqual([]);
  });

  it("finds by status, but never the agent on screen, and by an id it returned", () => {
    expect(agentIds({ status: "running" })).toBe("deploy");
    expect(agentIds({ status: "running" }, "deploy")).toEqual([]);
    expect(agentIds({ status: "idle" })).toEqual(["wren", "voice", "bill-a"]);
    expect(agentIds({ name: "bill-b" })).toBe("bill-b");
  });

  it("takes the one the user talks to over one the chat mentions, and that over any other", () => {
    const pick = (a: Partial<AgentCandidate>, b: Partial<AgentCandidate>, current = "x") => {
      const agents = [agent("jam", "Guitar Jam", a), agent("shop", "Guitar shop", b)];
      const match = matchAgent({ name: "guitar" }, agents, current);
      return match.kind === "one" ? match.item.id : match.kind;
    };
    expect(pick({}, {})).toBe("several");
    expect(pick({ talkedTo: true }, { mention: 0 })).toBe("jam");
    expect(pick({}, { mention: 2 })).toBe("shop");
    expect(pick({ talkedTo: true }, { talkedTo: true })).toBe("several");
    expect(pick({ talkedTo: true }, {}, "jam")).toBe("shop");
  });

  it('takes "that agent" for the one the conversation spoke of last', () => {
    const agents = [
      agent("old", "Docs", { mention: 3 }),
      agent("new", "Guitar Jam", { mention: 0 }),
    ];
    expect(matchAgent({ name: "that agent" }, agents, null)).toMatchObject({ item: { id: "new" } });
    expect(matchAgent({ name: "that one" }, AGENTS, null)).toEqual({ kind: "none" });
  });

  it("finds archived agents only when asked", () => {
    expect(agentIds({ name: "payments" })).toEqual([]);
    expect(agentIds({ name: "payments", archived: true })).toBe("old");
  });
});

function tab(tabId: string, name: string, kind: string, words: string[] = [kind]): TabCandidate {
  return { tabId, name, kind, words };
}

const PANE = [
  tab("a", "Wren", "agent"),
  tab("f", "README.md", "file"),
  tab("t1", "npm run dev", "terminal"),
];
const OTHERS = [tab("t2", "htop", "terminal"), tab("d", "Changes", "working diff", ["diff"])];

function tabIds(query: Parameters<typeof matchTab>[0], active = "a") {
  const match = matchTab(query, PANE, OTHERS, active);
  if (match.kind === "none") return [];
  return match.kind === "one" ? match.item.tabId : match.items.map((item) => item.tabId);
}

describe("matchTab", () => {
  it("counts from the left and from the right of the pane in use", () => {
    expect(tabIds({ position: 2 })).toBe("f");
    expect(tabIds({ position: -1 })).toBe("t1");
    expect(tabIds({ position: 7 })).toEqual([]);
  });

  it("steps to the next and the previous tab, round the ends", () => {
    expect(tabIds({ step: 1 })).toBe("f");
    expect(tabIds({ step: -1 })).toBe("t1");
    expect(tabIds({ step: 1 }, "t1")).toBe("a");
  });

  it("finds by name and by kind, in every pane", () => {
    expect(tabIds({ name: "the readme" })).toBe("f");
    expect(tabIds({ name: "diff" })).toBe("d");
    expect(tabIds({ name: "htop" })).toBe("t2");
    expect(tabIds({ name: "terminal" })).toEqual(["t1", "t2"]);
    expect(tabIds({ name: "calendar" })).toEqual([]);
  });
});
