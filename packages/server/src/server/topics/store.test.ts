import { createTempDirSync } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { TopicAgent, TopicToolInput } from "@getpaseo/protocol/topics";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { TopicStore, topicsSchema } from "./store.js";

const owner = { agentId: "one", name: "One", host: "first", serverId: "a", project: "Paseo" };
const partner = { ...owner, agentId: "two", name: "Two", host: "second", serverId: "b" };
const user = { accountId: "owner", label: "User", avatarRevision: null };
const draft = {
  question: "Post?",
  recommendation: "Send the response",
  action: { recipient: "Reviewer", text: "first\nsecond" },
};
let directory: string;
let db: DaemonDatabase;
let store: TopicStore;
function open() {
  db = openDaemonDatabase({
    path: path.join(directory, "paseo.db"),
    modules: [topicsSchema],
    logger: createTestLogger(),
  });
  store = new TopicStore(db, () => {});
}
beforeEach(() => {
  directory = createTempDirSync("paseo-topics-");
  open();
});
afterEach(() => {
  db.close();
});
function write(input: TopicToolInput, actor: TopicAgent = owner) {
  return store.agent({
    kind: "agent",
    actor,
    input,
    source: {
      agentId: actor.agentId,
      serverId: actor.serverId,
      itemId: "message",
      at: "2027-01-01",
    },
  })[0]!;
}
const create = { op: "create", title: "Review", line: "Ready to post" } as const;
it("rejects a stale action even when changed back; accepts only one answer and durably targets the asking peer", () => {
  const t = write(create);
  const ask = write({ op: "update", id: t.id, ...draft }, partner);
  expect(ask.owner).toEqual(owner);
  expect(ask.agents).toEqual([owner, partner]);
  write({ op: "update", id: t.id, ...draft, action: { steps: ["draft only"] } }, partner);
  const again = write({ op: "update", id: t.id, ...draft }, partner);
  const cmd = {
    op: "answer",
    choice: "approve",
    id: t.id,
    proposalId: ask.proposal!.id,
    revision: again.revision,
  } as const;
  expect(() => store.app(cmd, user)).toThrow(/current/);
  expect(store.pending()).toEqual([]);
  const current = { ...cmd, proposalId: again.proposal!.id };
  expect(store.app(current, user)[0]?.state).toBe("working");
  expect(() => store.app(current, user)).toThrow(/changed/);
  db.close();
  open();
  const jobs = store.pending();
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.to).toEqual(partner);
  expect(jobs[0]?.text).toBe(
    `[Topic ${t.id}]\nGo ahead. Send this exact text to Reviewer:\n\nfirst\nsecond`,
  );
  store.delivered(jobs[0]!);
  expect(store.get(t.id).state).toBe("working");
  expect(
    write({ op: "update", id: t.id, failure: "Rejected by recipient" }, partner),
  ).toMatchObject({ state: "needs_you", line: "Rejected by recipient", proposal: null });
  expect(() => write({ op: "close", id: t.id })).toThrow(/outcome/);
  const done = write({ op: "close", outcome: "done", id: t.id, line: "Delivered by hand" });
  expect(
    store.app(
      { op: "message", id: t.id, revision: done.revision, text: "Another question" },
      user,
    )[0],
  ).toMatchObject({ state: "discussing", outcomes: [{ line: "Delivered by hand" }] });
});
it("withdraws unclaimed approvals on an edit and keeps an ordinary message pending across recovery", () => {
  const asked = write({ ...create, ...draft });
  store.app(
    {
      op: "answer",
      id: asked.id,
      revision: asked.revision,
      proposalId: asked.proposal!.id,
      choice: "approve",
    },
    user,
  );
  const original = store.pending()[0]!;
  const revised = write({
    op: "update",
    id: asked.id,
    ...draft,
    action: { steps: ["Do not post. Prepare a draft only."] },
  });
  expect(store.isPending(original.id)).toBe(false);
  store.app(
    { op: "message", revision: revised.revision, id: revised.id, text: "  Ask me first.  " },
    user,
  );
  const reply = store.pending()[0]!;
  expect(reply.text).toContain("  Ask me first.  ");
  expect(reply.approval).toBe(false);
  const rerouted = { ...reply, id: "recovery", recovery: true, to: partner };
  store.delivered(reply, rerouted);
  db.close();
  open();
  expect(store.pending()).toEqual([rerouted]);
  expect(store.isPending(rerouted.id)).toBe(true);
  store.delivered(rerouted);
  expect(store.pending()).toEqual([]);
});
it("retains sources, overflow facts, agent links and settled history through a chain of merges", () => {
  const a = write({ ...create, facts: ["a", "b", "c"] });
  const b = write({ ...create, facts: ["d", "e"] }, partner);
  write({ op: "close", id: b.id, outcome: "decided", line: "No deploy" }, partner);
  write({ op: "merge", id: b.id, into: a.id });
  const c = write({ ...create, title: "Consolidated" });
  const result = store.app({ op: "merge", from: store.get(a.id), into: c }, user)[0]!;
  expect(store.get(b.id)).toEqual(result);
  expect(result.aliases).toEqual([a.id, b.id]);
  expect(result.agents).toEqual([owner, partner]);
  expect([...result.facts, ...(result.mergedFacts ?? [])]).toEqual(["a", "b", "c", "d", "e"]);
  expect(result.outcomes[0]?.line).toBe("No deploy");
  expect(result.sources.map((s) => s.agentId)).toContain("two");
  expect(store.snapshot().items).toEqual([result]);
});
it("reorders without changing dates; bulk drop is atomic on stale items and never authorizes a proposal", () => {
  const a = write({ ...create, ...draft });
  const b = write({ ...create, ...draft }, partner);
  const ordered = store.app({ op: "reorder", items: [b, a] }, user);
  expect(ordered.map((t) => [t.id, t.rank, t.updatedAt])).toEqual([
    [b.id, 0, b.updatedAt],
    [a.id, 1, a.updatedAt],
  ]);
  expect(() => store.app({ op: "drop", items: [ordered[0]!, a] }, user)).toThrow(/changed/);
  expect(store.pending()).toEqual([]);
  store.app({ op: "drop", items: ordered }, user);
  expect(store.pending().map((d) => d.approval)).toEqual([false, false]);
  expect(store.get(b.id).outcomes[0]?.kind).toBe("dropped");
});
it("lists all open and only recent resolutions, and returns old topics by id", () => {
  const a = write(create);
  const b = write(create);
  const query = { kind: "agent", actor: owner } as const;
  store.agent(
    { ...query, source: a.sources[0], input: { op: "close", id: a.id, outcome: "dropped" } },
    "2026-12-01T00:00:00Z",
  );
  expect(store.agent({ ...query, input: { op: "list" } }, "2027-01-01T00:00:00Z")).toEqual([b]);
  expect(store.agent({ ...query, input: { op: "list", id: a.id } })[0]?.state).toBe("settled");
});
