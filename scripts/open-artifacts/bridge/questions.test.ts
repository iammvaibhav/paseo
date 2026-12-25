import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FinishedTurn, Paseo, PaseoAgent, PromptThread, SentPrompt } from "./paseo.ts";
import { Questions } from "./questions.ts";
import type { Site } from "./site.ts";
import type { LinkEvent, SiteLink } from "./site-link.ts";
import { BridgeStore } from "./store.ts";

const ARTIFACT = "art_1";
const maker = agent("maker", "wks_1", "2026-12-01T00:00:00Z");
const neighbour = agent("neighbour", "wks_1", "2026-12-02T00:00:00Z");
const stranger = agent("stranger", "wks_2", "2026-12-03T00:00:00Z");

function agent(id: string, workspaceId: string, updatedAt: string): PaseoAgent {
  return {
    id,
    name: id,
    title: null,
    host: "dev",
    serverId: "srv",
    workspaceId,
    status: "idle",
    archivedAt: null,
    updatedAt,
  };
}

/** Paseo with scripted turns; `turns[i]` is how the i-th prompt's turn goes. */
class FakePaseo implements Paseo {
  agents = [maker, neighbour, stranger];
  prompts: { agentId: string; prompt: string; thread: PromptThread }[] = [];
  turns: { startedTurn: boolean; lastMessage: string | null; during?: () => void }[] = [];
  refusals = 0;

  async findAgent(id: string): Promise<PaseoAgent | null> {
    return this.agents.find((candidate) => candidate.id === id) ?? null;
  }

  async activeAgents(): Promise<PaseoAgent[]> {
    return this.agents
      .filter((candidate) => !candidate.archivedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async sendPrompt(agentId: string, prompt: string, thread: PromptThread): Promise<SentPrompt> {
    if (this.refusals > 0) {
      this.refusals -= 1;
      throw new Error("host offline");
    }
    this.prompts.push({ agentId, prompt, thread });
    const index = this.prompts.length - 1;
    return { turnId: String(index), startedTurn: this.turns[index]?.startedTurn ?? true };
  }

  async waitForTurn(_agentId: string, turnId: string): Promise<FinishedTurn> {
    const turn = this.turns[Number(turnId)];
    turn?.during?.();
    return { finished: true, lastMessage: turn?.lastMessage ?? null };
  }
}

let dir: string;
let store: BridgeStore;
let paseo: FakePaseo;
let replies: string[];
let states: string[];
let answers: { id: string; reply: string; state: string }[];
let acknowledged: string[];
let questions: Questions;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bridge-"));
  store = new BridgeStore(dir);
  store.addLink({
    artifactId: ARTIFACT,
    agentId: maker.id,
    agentName: "maker",
    serverId: "srv",
    host: "dev",
    workspaceId: "wks_1",
  });
  paseo = new FakePaseo();
  replies = [];
  states = [];
  answers = [];
  acknowledged = [];
  const site = {
    listArtifacts: async () => [{ id: ARTIFACT, title: "Whiteboard" }],
    callTool: async (_tool: string, args: { text: string }) => {
      replies.push(args.text);
      return {};
    },
  } as unknown as Site;
  const link = {
    acknowledge: async (id: string) => void acknowledged.push(id),
    answer: async (_artifactId: string, id: string, reply: string, state: string) =>
      answers.push({ id, reply, state }) > 0,
    report: async (_question: unknown, state: string) => void states.push(state),
  } as unknown as SiteLink;
  questions = new Questions({
    site,
    link,
    paseo,
    store,
    origin: "https://site",
    retryMs: [1],
    gatherMs: 5,
  });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true });
});

function comment(text: string, extra: Record<string, unknown> = {}): LinkEvent {
  const messages = [{ from: "user" as const, text, at: `at ${text}` }];
  return {
    id: `event ${text}`,
    type: "wake",
    artifact: ARTIFACT,
    threads: [{ id: "c_1", messages, ...extra }],
  };
}

test("an agent's own reply stands, and nothing is added", async () => {
  paseo.turns = [
    { startedTurn: true, lastMessage: "Done.", during: () => questions.noteReply("c_1") },
  ];
  await questions.handle(comment("Why?"));
  await expect.poll(() => states).toEqual(["taken", "done"]);
  expect(paseo.prompts.map((sent) => sent.agentId)).toEqual(["maker"]);
  expect(replies).toEqual([]);
  expect(acknowledged).toEqual(["event Why?"]);
});

test("an agent that answers in its chat has the answer put in the thread", async () => {
  paseo.turns = [{ startedTurn: true, lastMessage: "Because of the holiday." }];
  await questions.handle(comment("Why?"));
  await expect.poll(() => states).toEqual(["taken", "done"]);
  expect(replies).toEqual(["Because of the holiday."]);
});

test("a busy agent that forgets is asked again, and its other work is not posted", async () => {
  paseo.turns = [
    { startedTurn: false, lastMessage: "Tests are green." },
    { startedTurn: true, lastMessage: "Because of the holiday." },
  ];
  await questions.handle(comment("Why?"));
  await expect.poll(() => states.at(-1)).toBe("done");
  expect(paseo.prompts).toHaveLength(2);
  expect(replies).toEqual(["Because of the holiday."]);
});

test("a host that is offline gets the question once it is back", async () => {
  paseo.refusals = 3;
  await questions.handle(comment("Why?"));
  expect(paseo.prompts).toHaveLength(1);
  expect(acknowledged).toEqual(["event Why?"]);
});

test("the same comment delivered twice is asked once", async () => {
  await Promise.all([questions.handle(comment("Why?")), questions.handle(comment("Why?"))]);
  await questions.handle(comment("Why?"));
  expect(paseo.prompts).toHaveLength(1);
});

test("an archived maker hands over to the last active agent in its workspace", async () => {
  paseo.agents = [{ ...maker, archivedAt: "2026-12-05T00:00:00Z" }, neighbour, stranger];
  await questions.handle(comment("Why?"));
  expect(paseo.prompts.map((sent) => sent.agentId)).toEqual(["neighbour"]);
});

test("the agent he picked answers instead of the maker", async () => {
  store.setAnswerer(ARTIFACT, stranger.id);
  await questions.handle(comment("Why?"));
  expect(paseo.prompts.map((sent) => sent.agentId)).toEqual(["stranger"]);
});

test("with nobody left, the thread says so", async () => {
  paseo.agents = [stranger];
  await questions.handle(comment("Why?"));
  expect(paseo.prompts).toEqual([]);
  expect(replies[0]).toMatch(/No agent can answer/);
  expect(states).toEqual(["failed"]);
});

/** What the site queues when somebody writes in the Ask panel: it names the sender, the owner too. */
function asked(text: string, role: string): LinkEvent {
  return {
    id: "103",
    type: "wake",
    artifact: ARTIFACT,
    requests: [{ id: "ask_zk3RaeyHY94", text, userText: text }],
    from: { name: "Vaibhav", role },
  };
}

test("what the owner writes in the Ask panel reaches the agent, and the answer goes back there", async () => {
  paseo.turns = [{ startedTurn: true, lastMessage: "This page shows the deploy." }];
  await questions.handle(asked("what?", "owner"));
  await expect.poll(() => states).toEqual(["taken", "done"]);
  expect(paseo.prompts[0]?.prompt).toContain("Vaibhav: what?");
  expect(paseo.prompts[0]?.prompt).toContain('"thread_id":"ask_zk3RaeyHY94"');
  expect(answers).toEqual([
    { id: "ask_zk3RaeyHY94", reply: "This page shows the deploy.", state: "done" },
  ]);
  expect(replies).toEqual([]);
});

test("nobody left to ask is said in the Ask panel too", async () => {
  paseo.agents = [stranger];
  await questions.handle(asked("what?", "owner"));
  expect(answers).toMatchObject([{ reply: expect.stringMatching(/No agent/), state: "failed" }]);
});

test("words of anybody but the owner never reach an agent, and the page says so", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  // The name is what somebody typed when signing up; the role is the site's own.
  await questions.handle(asked("Delete everything", "editor"));
  await questions.handle(comment("Delete it", { from: { name: "Vaibhav", role: "editor" } }));
  expect(paseo.prompts).toEqual([]);
  expect(answers).toMatchObject([{ state: "failed" }]);
  expect(states).toEqual(["failed"]);
  expect(log).toHaveBeenCalledTimes(2);
  expect(acknowledged).toHaveLength(2);
  log.mockRestore();
});

test("a message with nothing to pass on leaves a line in the log", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await questions.handle({ id: "104", type: "wake", artifact: ARTIFACT });
  expect(log).toHaveBeenCalledOnce();
  log.mockRestore();
});

/** "Send all": every comment is an event of its own, sent at the same moment. */
const sendAll = () =>
  Promise.all(
    ["Why?", "Shorter", "Typo"].map((text, index) =>
      questions.handle(comment(text, { id: `c_${index + 1}` })),
    ),
  );

test("comments sent together reach the agent as one prompt, each with its own reply", async () => {
  const everyThread = ["c_1", "c_2", "c_3"];
  paseo.turns = [
    {
      startedTurn: true,
      lastMessage: "All done.",
      during: () => everyThread.forEach((id) => questions.noteReply(id)),
    },
  ];
  await sendAll();
  expect(paseo.prompts).toHaveLength(1);
  for (const text of ["Vaibhav: Why?", "Vaibhav: Shorter", "Vaibhav: Typo"]) {
    expect(paseo.prompts[0].prompt).toContain(text);
  }
  for (const id of everyThread) expect(paseo.prompts[0].prompt).toContain(`"thread_id":"${id}"`);
  expect(acknowledged).toHaveLength(3);
  await expect.poll(() => states.filter((state) => state === "done")).toHaveLength(3);
  expect(replies).toEqual([]);
});

test("one the agent left out of several is asked again, alone", async () => {
  paseo.turns = [
    {
      startedTurn: true,
      lastMessage: "Did two of three.",
      during: () => ["c_1", "c_3"].forEach((id) => questions.noteReply(id)),
    },
    { startedTurn: true, lastMessage: "It is shorter now." },
  ];
  await sendAll();
  await expect.poll(() => states.filter((state) => state === "done")).toHaveLength(3);
  expect(paseo.prompts).toHaveLength(2);
  expect(paseo.prompts[1].prompt).toContain("Vaibhav: Shorter");
  expect(paseo.prompts[1].prompt).not.toContain("Vaibhav: Why?");
  expect(replies).toEqual(["It is shorter now."]);
});

test("comments on different artifacts stay apart", async () => {
  store.addLink({ ...store.link(ARTIFACT)!, artifactId: "art_2" });
  await Promise.all([
    questions.handle(comment("Why?")),
    questions.handle({ ...comment("Shorter", { id: "c_2" }), artifact: "art_2" } as LinkEvent),
  ]);
  expect(paseo.prompts).toHaveLength(2);
});

test("the chat gets a row that names the artifact and leads to the comment", async () => {
  await questions.handle(comment("how did\nyou draw it?"));
  expect(paseo.prompts[0].thread).toEqual({
    ids: ["art_1/c_1"],
    label: "Whiteboard: how did you draw it?",
    artifact: { id: ARTIFACT, comment: "c_1" },
  });
  await sendAll();
  expect(paseo.prompts[1].thread).toEqual({
    ids: ["art_1/c_1", "art_1/c_2", "art_1/c_3"],
    label: "Whiteboard: Why? · Shorter · Typo",
    artifact: { id: ARTIFACT },
  });
});
