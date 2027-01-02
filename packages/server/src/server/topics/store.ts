import { randomUUID } from "node:crypto";
import {
  TopicSchema,
  type Topic,
  type TopicAgent,
  type TopicCommand,
  type TopicQuery,
  type TopicSource,
  type TopicResult,
} from "@getpaseo/protocol/topics";
import type { DaemonDatabase, ReadSql, WriteSql, SchemaModule } from "../database/index.js";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";

export const topicsSchema: SchemaModule = {
  name: "topics",
  migrations: [
    {
      up(sql) {
        sql.exec(`
 CREATE TABLE topics_current(id TEXT PRIMARY KEY, version INTEGER NOT NULL, record TEXT NOT NULL);
 CREATE INDEX topics_changed ON topics_current(version);
 CREATE TABLE topics_history(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, record TEXT NOT NULL);
 CREATE TABLE topics_alias(id TEXT PRIMARY KEY, target TEXT NOT NULL);
 CREATE TABLE topics_outbox(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, topic TEXT NOT NULL, payload TEXT NOT NULL, phase TEXT NOT NULL);
 CREATE INDEX topics_delivery ON topics_outbox(phase,seq);
`);
      },
    },
  ],
};
export interface Dispatch {
  id: string;
  topic: string;
  to: TopicAgent;
  text: string;
  author: UserMessageAuthor;
  approval: boolean;
  proposalId?: string;
  revision: number;
  recovery: boolean;
}
type AgentQuery = Extract<TopicQuery, { kind: "agent" }>;
const recentMs = 3 * 86400000;
function requireText(value: string | undefined, label: string) {
  if (!value?.trim()) throw new Error(`${label} is required`);
  return value.trim();
}
function decode(r: { record: string }) {
  return TopicSchema.parse(JSON.parse(r.record));
}
function lookup(sql: ReadSql, id: string, revision?: number) {
  const row = sql.get<{ record: string }>(
    "SELECT record FROM topics_current WHERE id=coalesce((SELECT target FROM topics_alias WHERE id=?),?)",
    id,
    id,
  );
  if (!row) throw new Error("Topic not found");
  const topic = decode(row);
  if (revision !== undefined && (topic.id !== id || topic.revision !== revision))
    throw new Error("This topic changed. Review it again.");
  return topic;
}
function save(sql: WriteSql, t: Topic) {
  t.revision++;
  const record = JSON.stringify(TopicSchema.parse(t));
  sql.run("INSERT INTO topics_history(id,record) VALUES(?,?)", t.id, record);
  sql.run(
    "INSERT INTO topics_current(id,version,record) VALUES(?,last_insert_rowid(),?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,record=excluded.record",
    t.id,
    record,
  );
  return t;
}
function addSource(t: Topic, actor: TopicAgent, source: TopicSource) {
  if (!t.agents.some((a) => a.agentId === actor.agentId && a.serverId === actor.serverId))
    t.agents.push(actor);
  if (
    !t.sources.some(
      (s) =>
        s.agentId === source.agentId &&
        s.itemId === source.itemId &&
        s.threadId === source.threadId &&
        s.commentId === source.commentId &&
        s.serverId === source.serverId,
    )
  )
    t.sources.push({ ...source, originTopicId: source.originTopicId ?? t.id });
}
function finish(t: Topic, kind: "decided" | "done" | "dropped", line: string, at: string) {
  t.outcomes.push({ kind, line, at });
  t.state = "settled";
  t.line = line;
  t.proposal = null;
  t.rank = null;
  delete t.assignee;
}
function merge(sql: WriteSql, from: Topic, into: Topic, at: string) {
  if (from.id === into.id) throw new Error("Choose two different topics");
  if (from.proposal && into.proposal)
    throw new Error("Resolve one of the two decisions before merging.");
  if (from.assignee && !into.proposal) into.assignee = from.assignee;
  const aliases = [from.id, ...from.aliases];
  into.aliases.push(...aliases);
  for (const id of aliases)
    sql.run("INSERT OR REPLACE INTO topics_alias(id,target) VALUES(?,?)", id, into.id);
  for (const a of from.agents)
    if (!into.agents.some((b) => b.agentId === a.agentId && b.serverId === a.serverId))
      into.agents.push(a);
  for (const s of from.sources) addSource(into, from.owner, s);
  const facts = [
    ...new Set([
      ...into.facts,
      ...from.facts,
      ...(into.mergedFacts ?? []),
      ...(from.mergedFacts ?? []),
    ]),
  ];
  into.facts = facts.slice(0, 3);
  into.mergedFacts = facts.slice(3);
  into.outcomes.push(...from.outcomes);
  into.outcomes.sort((a, b) => a.at.localeCompare(b.at));
  if (from.proposal || (into.state === "settled" && from.state !== "settled")) {
    into.state = from.state;
    into.line = from.line;
    into.proposal = from.proposal;
    into.rank = null;
  }
  if (from.delivery) into.delivery = from.delivery;
  into.updatedAt = at;
  sql.run("UPDATE topics_outbox SET topic=? WHERE topic=?", into.id, from.id);
  sql.run("DELETE FROM topics_current WHERE id=?", from.id);
  return save(sql, into);
}
function cancelPendingApproval(sql: WriteSql, t: Topic) {
  sql.run(
    "UPDATE topics_outbox SET phase='superseded' WHERE topic=? AND phase='pending' AND json_extract(payload,'$.approval')=1",
    t.id,
  );
  if (!sql.get("SELECT 1 FROM topics_outbox WHERE topic=? AND phase='pending'", t.id))
    t.delivery = null;
}
function reviseFields(t: Topic, q: AgentQuery["input"]) {
  if (q.title !== undefined) t.title = requireText(q.title, "title");
  if (q.line !== undefined) t.line = requireText(q.line, "line");
  if (q.priority) t.priority = q.priority;
  if (q.facts) t.facts = q.facts;
  if (q.date !== undefined) {
    if (q.date !== null && !Number.isFinite(Date.parse(q.date))) throw new Error("Use an ISO date");
    t.date = q.date;
  }
}

function revise(t: Topic, q: AgentQuery["input"], actor: TopicAgent, sql: WriteSql) {
  reviseFields(t, q);
  const ask = q.question !== undefined || q.action !== undefined || q.recommendation !== undefined;
  const state =
    q.failure !== undefined || ask
      ? "needs_you"
      : (q.state ?? (t.state === "settled" ? "discussing" : t.state));
  if (t.proposal && state !== "needs_you")
    throw new Error("Only the app can answer a pending decision");
  if (state !== t.state) t.rank = null;
  t.state = state;
  if (q.failure !== undefined || ask) {
    cancelPendingApproval(sql, t);
    t.assignee = actor;
    if (q.failure !== undefined) t.line = requireText(q.failure, "failure");
    t.proposal = ask ? proposal(q, actor) : null;
  } else if (q.state === "needs_you" && !t.proposal)
    throw new Error("Provide question, recommendation and action");
}

function proposal(q: AgentQuery["input"], asker: TopicAgent) {
  const action = q.action;
  if (!action) throw new Error("Provide the exact steps or recipient and text");
  if (
    "steps" in action
      ? action.steps.some((s) => !s.trim())
      : !action.text.trim() || !action.recipient.trim()
  )
    throw new Error("The action cannot be blank");
  return {
    id: randomUUID(),
    asker,
    question: requireText(q.question, "question"),
    recommendation: requireText(q.recommendation, "recommendation"),
    action,
  };
}

// The outbox carries proposal identity separately. Preserve the text and line breaks in chat.
function approvalText({ action }: NonNullable<Topic["proposal"]>) {
  if ("text" in action)
    return `Go ahead. Send this exact text to ${action.recipient}:\n\n${action.text}`;
  const steps = action.steps.map((step, i) => `${i + 1}. ${step}`);
  return `Go ahead with these steps only:\n${steps.join("\n")}`;
}

export class TopicStore {
  constructor(
    private db: DaemonDatabase,
    private changed: (topics: Topic[]) => void,
  ) {}
  snapshot(since = 0): TopicResult {
    return this.db.read((sql) => {
      const cursor = sql.get<{ n: number }>(
        "SELECT coalesce(max(seq),0) AS n FROM topics_history",
      )!.n;
      return {
        cursor,
        items: sql
          .all<{ record: string }>(
            "SELECT record FROM topics_current WHERE version>? ORDER BY version DESC",
            since > cursor ? 0 : since,
          )
          .map(decode),
      };
    });
  }
  get(id: string) {
    return this.db.read((sql) => lookup(sql, id));
  }
  agent({ actor, input: q, source }: AgentQuery, at = new Date().toISOString()): Topic[] {
    if (q.op === "list")
      return q.id
        ? [this.get(q.id)]
        : (this.snapshot().items ?? []).filter(
            (t) => t.state !== "settled" || Date.parse(t.updatedAt) >= Date.parse(at) - recentMs,
          );
    if (!source || actor.serverId !== source.serverId)
      throw new Error("A source message is required");
    const result = this.db.write((sql) => {
      const t: Topic =
        q.op === "create"
          ? {
              id: randomUUID(),
              title: requireText(q.title, "title"),
              line: requireText(q.line, "line"),
              revision: 0,
              owner: actor,
              agents: [],
              sources: [],
              facts: [],
              priority: "normal",
              date: null,
              rank: null,
              state: "discussing",
              proposal: null,
              delivery: null,
              outcomes: [],
              aliases: [],
              createdAt: at,
              updatedAt: at,
            }
          : lookup(sql, requireText(q.id, "id"), q.ifRevision);
      addSource(t, actor, source);
      t.updatedAt = at;
      if (q.op === "merge") return merge(sql, t, lookup(sql, requireText(q.into, "into")), at);
      if (q.op === "close") {
        cancelPendingApproval(sql, t);
        if (t.state === "settled") throw new Error("Already settled");
        if (
          t.owner.agentId !== actor.agentId &&
          t.proposal?.asker.agentId !== actor.agentId &&
          t.assignee?.agentId !== actor.agentId
        )
          throw new Error("Only the owner or current asker can settle this topic");
        if (!q.outcome) throw new Error("Provide outcome: decided, done or dropped");
        finish(
          t,
          q.outcome,
          q.outcome === "dropped"
            ? q.line?.trim() || "Dropped"
            : requireText(q.line, "outcome line"),
          at,
        );
      } else {
        revise(t, q, actor, sql);
      }
      return save(sql, t);
    });
    this.changed([result]);
    return [result];
  }
  app(cmd: TopicCommand, author: UserMessageAuthor, at = new Date().toISOString()): Topic[] {
    const result = this.db.write((sql) => {
      if (cmd.op === "merge")
        return [
          merge(
            sql,
            lookup(sql, cmd.from.id, cmd.from.revision),
            lookup(sql, cmd.into.id, cmd.into.revision),
            at,
          ),
        ];
      const refs = "items" in cmd ? cmd.items : [cmd];
      const selected = refs.map((v) => lookup(sql, v.id, v.revision));
      if (new Set(selected.map((t) => t.id)).size !== selected.length)
        throw new Error("Duplicate topic");
      if (cmd.op === "reorder" && selected.some((t) => t.state !== selected[0]?.state))
        throw new Error("Reorder within one group");
      return selected.map((t, index) => {
        if (cmd.op === "reorder") {
          t.rank = index;
          return save(sql, t);
        }
        if (t.state === "settled" && cmd.op !== "message") throw new Error("Already settled");
        const ask = t.proposal;
        const to = ask?.asker ?? t.assignee ?? t.owner;
        if (cmd.op === "answer" && (!ask || ask.id !== cmd.proposalId || t.state !== "needs_you"))
          throw new Error("This proposal is no longer current");
        let text: string;
        let approval = false;
        if (cmd.op === "message") {
          requireText(cmd.text, "message");
          text = cmd.text;
          if (t.state === "needs_you" || t.state === "settled") {
            t.state = "discussing";
            t.line = "Waiting for a reply";
          }
        } else if (cmd.op === "answer" && cmd.choice === "approve" && ask) {
          approval = true;
          t.state = "working";
          t.line = "Approved · awaiting the result";
          text = approvalText(ask);
        } else if (cmd.op === "answer" && cmd.choice === "later") {
          text = "Not now. Do not proceed.";
          t.state = "discussing";
          t.line = "Deferred · " + t.line.slice(0, 580);
        } else {
          text = "Dropped. Do not proceed.";
          cancelPendingApproval(sql, t);
          finish(t, "dropped", "Closed by Vaibhav", at);
        }
        const dispatch: Dispatch = {
          id: randomUUID(),
          topic: t.id,
          to,
          text: `[Topic ${t.id}]\n${text}`,
          author,
          approval,
          proposalId: ask?.id,
          revision: t.revision,
          recovery: false,
        };
        sql.run(
          "INSERT INTO topics_outbox(id,topic,payload,phase) VALUES(?,?,?,'pending')",
          dispatch.id,
          t.id,
          JSON.stringify(dispatch),
        );
        t.updatedAt = at;
        t.delivery = `Waiting for ${to.name} · ${to.host}`;
        t.proposal = null;
        t.rank = null;
        return save(sql, t);
      });
    });
    this.changed(result);
    return result;
  }
  pending() {
    return this.db.read((sql) =>
      sql
        .all<{ payload: string; topic: string }>(
          "SELECT payload,topic FROM topics_outbox WHERE phase='pending' ORDER BY seq",
        )
        .map((row) => {
          const job = JSON.parse(row.payload) as Dispatch;
          job.topic = row.topic;
          return job;
        }),
    );
  }
  isPending(id: string) {
    return this.db.read((sql) =>
      Boolean(sql.get("SELECT 1 FROM topics_outbox WHERE id=? AND phase='pending'", id)),
    );
  }
  delivered(job: Dispatch, recovery?: Dispatch) {
    const updated = this.db.write((sql) => {
      const t = lookup(sql, job.topic);
      if (recovery) {
        sql.run(
          "UPDATE topics_outbox SET id=?,payload=? WHERE id=? AND phase='pending'",
          recovery.id,
          JSON.stringify(recovery),
          job.id,
        );
        t.delivery = "Owner unavailable · Wren is helping";
      } else {
        sql.run("UPDATE topics_outbox SET phase='delivered' WHERE id=?", job.id);
        if (sql.get("SELECT 1 FROM topics_outbox WHERE topic=? AND phase='pending'", t.id))
          return null;
        t.delivery = job.recovery ? "Sent to Wren for recovery" : null;
      }
      return save(sql, t);
    });
    if (updated) this.changed([updated]);
  }
}
