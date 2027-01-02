import { createTempDirSync } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readTopicMessage, type TopicAgent, type TopicToolInput } from "@getpaseo/protocol/topics";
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
function open(schema = topicsSchema) {
  db = openDaemonDatabase({
    path: path.join(directory, "paseo.db"),
    modules: [schema],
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
  expect(store.activity(store.get(t.id))).toContainEqual(
    expect.objectContaining({ kind: "approved", by: "Vaibhav", action: draft.action }),
  );
  expect(readTopicMessage(jobs[0]!.text)).toEqual({
    id: t.id,
    title: t.title,
    text: `Go ahead. Send this exact text to Reviewer:\n\nfirst\nsecond`,
  });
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
  ).toMatchObject({ state: "settled", outcomes: [{ line: "Delivered by hand" }] });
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
it("keeps the decision during questions, and only its asker can withdraw or replace it", () => {
  const t = write(create);
  const ask = write({ op: "update", id: t.id, ...draft }, partner);
  const cmd = {
    op: "answer",
    id: t.id,
    proposalId: ask.proposal!.id,
    revision: ask.revision,
    choice: "approve",
  } as const;
  const waiting = store.app(
    { op: "message", id: t.id, revision: ask.revision, text: "Why?" },
    user,
  )[0]!;
  expect(waiting).toMatchObject({
    revision: ask.revision,
    state: "needs_you",
    proposal: ask.proposal,
  });
  expect(store.pending()[0]).toMatchObject({ approval: false, text: "Why?", to: owner });
  expect(() => write({ op: "update", id: t.id, withdraw: "no", state: "working" })).toThrow(
    /asking agent/,
  );
  expect(() => write({ op: "update", id: t.id, ...draft })).toThrow(/asking agent/);
  const next = write(
    { op: "update", id: t.id, withdraw: "Decided in the thread", state: "working" },
    partner,
  );
  expect(next).toMatchObject({
    state: "working",
    proposal: null,
    withdrawals: [{ by: "Two", reason: "Decided in the thread" }],
  });
  expect(store.activity(next)[0]).toMatchObject({
    kind: "withdrawn",
    by: "Two",
    line: "Decided in the thread",
  });
  expect(() => store.app(cmd, user)).toThrow(/changed/);
  expect(store.pending().some((j) => j.approval)).toBe(false);
});
it.each(["drop", "close"] as const)(
  "keeps the status and the user's %s when the agent signs off later",
  (op) => {
    const t = write({ ...create, ...draft });
    const label = op === "drop" ? "Dropped by Vaibhav" : "Closed by Vaibhav";
    const closed = store.app(
      op === "drop" ? { op: "drop", items: [t] } : { op: "close", id: t.id, revision: t.revision },
      user,
    )[0]!;
    expect(closed.line).toBe(t.line);
    expect(store.pending()[0]?.text).toContain("already closed");
    expect(write({ op: "close", id: t.id })).toEqual(closed);
    const after = write({ op: "close", id: t.id, line: "Left the draft unsent", outcome: "done" });
    expect(after).toMatchObject({
      state: "settled",
      line: t.line,
      outcomes: [{ kind: "dropped", closedBy: label, line: "Left the draft unsent" }],
    });
    expect(write({ op: "close", id: t.id, line: "Left the draft unsent" })).toEqual(after);
    expect(store.pending()).toHaveLength(1);
  },
);
it("repairs only a duplicate of a confirmed topic comment and leaves the original and other hosts intact", () => {
  db.close();
  directory = createTempDirSync("topics-upgrade-");
  open({ ...topicsSchema, migrations: topicsSchema.migrations.slice(0, 1) });
  const source = {
    serverId: owner.serverId,
    agentId: owner.agentId,
    threadId: "dth_test",
    itemId: "origin",
    commentId: "621",
    at: "2027-01-01",
  };
  const real = write(create);
  const other = write({ ...create, title: "Different work" });
  const elsewhere = { ...source, serverId: partner.serverId };
  db.write((sql) => {
    for (const record of [
      { ...real, sources: [...real.sources, { ...source, fromTopic: true }] },
      { ...other, sources: [...other.sources, source, elsewhere] },
    ])
      sql.run("UPDATE topics_current SET record=? WHERE id=?", JSON.stringify(record), record.id);
  });
  const cursor = store.snapshot().cursor!;
  db.close();
  open();
  expect(store.get(real.id).sources).toContainEqual({ ...source, fromTopic: true });
  expect(store.get(other.id)).toEqual({ ...other, sources: [...other.sources, elsewhere] });
  expect(store.snapshot(cursor).items?.map((t) => t.id)).toEqual([other.id]);
});
it("detaches shared unclaimed chats at startup, retaining shared main messages and other hosts", () => {
  db.close();
  directory = createTempDirSync("topics-chat-upgrade-");
  open({ ...topicsSchema, migrations: topicsSchema.migrations.slice(0, 2) });
  const a = write(create),
    b = write(create),
    c = write(create, partner);
  const link = { threadId: "dth_unrelated", commentId: "655" };
  db.write((sql) => {
    for (const item of [a, b, c]) {
      const record = { ...item, sources: [...item.sources, { ...item.sources[0], ...link }] };
      sql.run("UPDATE topics_current SET record=? WHERE id=?", JSON.stringify(record), item.id);
    }
  });
  const cursor = store.snapshot().cursor!;
  db.close();
  open();
  expect(store.get(a.id)).toEqual(a);
  expect(store.get(b.id)).toEqual(b);
  expect(store.get(c.id).sources.at(-1)).toMatchObject(link);
  expect(
    store
      .snapshot(cursor)
      .items?.map((t) => t.id)
      .sort(),
  ).toEqual([a.id, b.id].sort());
});
it("an inferred thread must fit the topic; omitting it preserves the edit and contributor", () => {
  const other = write(create);
  const source = {
    serverId: partner.serverId,
    agentId: partner.agentId,
    threadId: "dth_side",
    commentId: "1",
    itemId: "side",
    at: "2027-01-01",
  };
  const query = { kind: "agent", actor: partner, source } as const;
  expect(store.agent({ ...query, input: create })[0]?.sources).toEqual([]);
  expect(store.agent({ ...query, input: { ...create, threadId: "another" } })[0]?.sources).toEqual(
    [],
  );
  const target = store.agent({ ...query, input: { ...create, threadId: source.threadId } })[0]!;
  const next = { ...source, commentId: "2" };
  const change = { op: "update", id: other.id, line: "Still working" } as const;
  expect(store.agent({ ...query, source: next, input: change })[0]).toMatchObject({
    line: change.line,
    sources: other.sources,
    agents: [owner, partner],
  });
  expect(
    store.agent({ ...query, source: next, input: { ...change, threadId: source.threadId } })[0]
      ?.sources,
  ).toEqual(other.sources);
  expect(
    store.agent({ ...query, source: next, input: { ...change, id: target.id } })[0]?.sources.at(-1),
  ).toMatchObject(next);
  expect(
    store.agent({ ...query, source: { ...next, threadId: "not-linked" }, input: change })[0]
      ?.sources,
  ).toEqual(other.sources);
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
