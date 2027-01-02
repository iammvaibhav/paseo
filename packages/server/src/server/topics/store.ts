import { randomUUID } from "node:crypto";
import { readActivity, type TopicAudit } from "./activity.js";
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
    {
      // A question sent through Topics has a definitive owner. Older versions
      // sometimes also attached that same comment to a different topic.
      up(sql) {
        const conflicts = sql.all<{ id: string; idx: number }>(`
          WITH links AS (
            SELECT t.id,s.key AS idx,s.value->>'serverId' AS host,s.value->>'threadId' AS thread,
                   s.value->>'commentId' AS comment,s.value->>'fromTopic' AS owned
            FROM topics_current t,json_each(t.record,'$.sources') s
            WHERE s.value->>'threadId' IS NOT NULL
          )
          SELECT DISTINCT a.id,a.idx FROM links a JOIN links b USING(host,thread,comment)
          WHERE a.id<>b.id AND a.owned IS NOT 1 AND b.owned=1
          ORDER BY a.id,a.idx DESC`);
        removeSources(sql, conflicts);
      },
    },
    {
      // A steer could be adopted by several topics before any had posted
      // a question. Shared message anchors are fine; shared chats are not.
      up(sql) {
        const disputed = sql.all<{ id: string; idx: number }>(`
          WITH links AS (
            SELECT t.id,s.key AS idx,s.value->>'serverId' AS host,s.value->>'threadId' AS thread,
                   s.value->>'fromTopic' AS owned
            FROM topics_current t,json_each(t.record,'$.sources') s
            WHERE s.value->>'threadId' IS NOT NULL
          ), shared AS (
            SELECT host,thread FROM links GROUP BY host,thread HAVING count(DISTINCT id)>1
          )
          SELECT id,idx FROM links JOIN shared USING(host,thread)
          WHERE owned IS NOT 1 ORDER BY id,idx DESC`);
        removeSources(sql, disputed);
      },
    },
  ],
};
/** Indices are descending per topic. Publish repairs without invalidating valid proposals. */
function removeSources(sql: WriteSql, rows: readonly { id: string; idx: number }[]) {
  const repairs = new Map<string, Topic>();
  for (const { id, idx } of rows) {
    const topic = repairs.get(id) ?? lookup(sql, id);
    topic.sources.splice(idx, 1);
    repairs.set(id, topic);
  }
  const at = new Date().toISOString();
  for (const topic of repairs.values())
    save(sql, topic, { at, actorId: "daemon", by: "Paseo", operation: "repair-sources" }, false);
}

export interface Dispatch {
  id: string;
  topic: string;
  to: TopicAgent;
  text: string;
  /** Present only for a question, not a decision or a pre-thread outbox entry. */
  context?: string;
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
function decode(r: { record: string }, sql: ReadSql) {
  const t = TopicSchema.parse(JSON.parse(r.record));
  // The first version overwrote the status when the user closed the topic.
  const last = t.outcomes.at(-1);
  if (
    t.state === "settled" &&
    last?.kind === "dropped" &&
    !last.closedBy &&
    last.line === "Closed by Vaibhav"
  ) {
    const previous = sql.get<{ record: string }>(
      "SELECT record FROM topics_history WHERE id=? AND json_extract(record,'$.state')!='settled' ORDER BY seq DESC LIMIT 1",
      t.id,
    );
    if (previous) {
      last.closedBy = "Closed by Vaibhav";
      t.line = last.line = TopicSchema.parse(JSON.parse(previous.record)).line;
    }
  }
  return t;
}
function lookup(sql: ReadSql, id: string, revision?: number) {
  const row = sql.get<{ record: string }>(
    "SELECT record FROM topics_current WHERE id=coalesce((SELECT target FROM topics_alias WHERE id=?),?)",
    id,
    id,
  );
  if (!row) throw new Error("Topic not found");
  const topic = decode(row, sql);
  if (revision !== undefined && (topic.id !== id || topic.revision !== revision))
    throw new Error("This topic changed. Review it again.");
  return topic;
}
// The change cursor advances for chat traffic too. Only edits to the topic
// itself invalidate an answer to the proposal the user is looking at.
function save(sql: WriteSql, t: Topic, audit: TopicAudit, changeRevision = true) {
  if (changeRevision) t.revision++;
  const current = TopicSchema.parse(t);
  const record = JSON.stringify(current);
  sql.run(
    "INSERT INTO topics_history(id,record) VALUES(?,?)",
    t.id,
    JSON.stringify({ ...current, audit }),
  );
  sql.run(
    "INSERT INTO topics_current(id,version,record) VALUES(?,last_insert_rowid(),?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,record=excluded.record",
    t.id,
    record,
  );
  return t;
}
/** Only the hub knows about other agents' topics, including merged and settled ones. */
function discussionSource(sql: ReadSql, t: Topic, q: AgentQuery["input"], source?: TopicSource) {
  if (!source?.threadId) return source;
  const linked = t.sources.some(
    (s) => s.serverId === source.serverId && s.threadId === source.threadId,
  );
  // Older peers can still infer the last steered thread on create.
  if (!linked && q.threadId !== source.threadId) return;
  const other = sql.get(
    `SELECT 1 FROM topics_current t,json_each(t.record,'$.sources') s
    WHERE t.id<>? AND json_extract(s.value,'$.serverId')=? AND json_extract(s.value,'$.threadId')=? LIMIT 1`,
    t.id,
    source.serverId,
    source.threadId,
  );
  return other ? undefined : source;
}

function addSource(t: Topic, actor: TopicAgent, source?: TopicSource) {
  if (!t.agents.some((a) => a.agentId === actor.agentId && a.serverId === actor.serverId))
    t.agents.push(actor);
  if (!source) return;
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
function merge(sql: WriteSql, from: Topic, into: Topic, audit: TopicAudit) {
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
  if (from.withdrawals)
    into.withdrawals = [...(into.withdrawals ?? []), ...from.withdrawals].sort((a, b) =>
      a.at.localeCompare(b.at),
    );
  into.outcomes.sort((a, b) => a.at.localeCompare(b.at));
  if (from.proposal || (into.state === "settled" && from.state !== "settled")) {
    into.state = from.state;
    into.line = from.line;
    into.proposal = from.proposal;
    into.rank = null;
  }
  if (from.delivery) into.delivery = from.delivery;
  into.updatedAt = audit.at;
  sql.run("UPDATE topics_outbox SET topic=? WHERE topic=?", into.id, from.id);
  sql.run("DELETE FROM topics_current WHERE id=?", from.id);
  return save(sql, into, { ...audit, merged: from.title });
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

function withdraw(
  t: Topic,
  q: AgentQuery["input"],
  actor: TopicAgent,
  at: string,
  replace: boolean,
) {
  const pending = t.proposal;
  if (!pending) throw new Error("There is no pending question");
  if (pending.asker.agentId !== actor.agentId || pending.asker.serverId !== actor.serverId)
    throw new Error("Only the asking agent can withdraw or replace this question");
  const reason =
    q.withdraw === undefined
      ? "Replaced the proposal"
      : requireText(q.withdraw, "withdrawal reason");
  (t.withdrawals ??= []).push({ by: actor.name, question: pending.question, reason, at });
  t.proposal = null;
  if (!replace && !q.failure) {
    if (q.state === "needs_you") throw new Error("Provide the replacement proposal");
    t.state = q.state ?? "discussing";
    t.rank = null;
  }
}

function revise(t: Topic, q: AgentQuery["input"], actor: TopicAgent, sql: WriteSql, at: string) {
  reviseFields(t, q);
  const ask = q.question !== undefined || q.action !== undefined || q.recommendation !== undefined;
  if (q.withdraw !== undefined || (t.proposal && (ask || q.failure !== undefined)))
    withdraw(t, q, actor, at, ask);
  if (t.proposal && q.state && q.state !== "needs_you")
    throw new Error(
      "The asker can withdraw this question with withdraw: 'reason'. A state change alone cannot answer it.",
    );
  if (t.proposal) return;
  const state = q.failure !== undefined || ask ? "needs_you" : nextState(t, q);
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

function nextState(t: Topic, q: AgentQuery["input"]) {
  return q.state ?? (t.state === "settled" ? "discussing" : t.state);
}
function checkDecision(t: Topic, cmd: TopicCommand) {
  if (
    cmd.op === "answer" &&
    (!t.proposal || t.proposal.id !== cmd.proposalId || t.state !== "needs_you")
  )
    throw new Error("This proposal is no longer current");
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

function replyContext(t: Topic) {
  const ask = t.proposal;
  const shorten = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const action = ask?.action;
  const context = {
    title: t.title,
    description: t.description,
    status: t.line,
    question: ask?.question,
    proposed:
      action &&
      ("steps" in action
        ? action.steps.map((step) => shorten(step, 160))
        : { recipient: action.recipient, text: shorten(action.text, 800) }),
  };
  return `[Topic ${t.id}] Context only, not approval: ${JSON.stringify(context)}`;
}

function settle(t: Topic, q: AgentQuery["input"], actor: TopicAgent, sql: WriteSql, at: string) {
  if (
    t.owner.agentId !== actor.agentId &&
    t.proposal?.asker.agentId !== actor.agentId &&
    t.assignee?.agentId !== actor.agentId &&
    !(
      t.state === "settled" &&
      t.agents.some((a) => a.agentId === actor.agentId && a.serverId === actor.serverId)
    )
  )
    throw new Error("Only the owner or current asker can settle this topic");
  if (t.state === "settled") {
    const last = t.outcomes.at(-1);
    const line = q.line?.trim();
    if (!last || !line || last.line === line) return false;
    last.line = line;
    if (!last.closedBy) t.line = line;
  } else {
    if (!q.outcome) throw new Error("Provide outcome: decided, done or dropped");
    cancelPendingApproval(sql, t);
    finish(
      t,
      q.outcome,
      q.outcome === "dropped" ? q.line?.trim() || "Dropped" : requireText(q.line, "outcome line"),
      at,
    );
  }
  t.updatedAt = at;
  return true;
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
          .map((row) => decode(row, sql)),
      };
    });
  }
  activity(topic: Topic) {
    return this.db.read((sql) => readActivity(sql, topic));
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
    if (source && actor.serverId !== source.serverId)
      throw new Error("The discussion belongs to another host");
    const result = this.db.write((sql) => {
      const t: Topic =
        q.op === "create"
          ? {
              id: randomUUID(),
              title: requireText(q.title, "title"),
              description:
                q.description !== undefined ? requireText(q.description, "description") : undefined,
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
      if (q.op === "close") {
        if (!settle(t, q, actor, sql, at)) return t;
      } else if (q.op !== "merge") revise(t, q, actor, sql, at);
      addSource(t, actor, discussionSource(sql, t, q, source));
      t.updatedAt = at;
      const audit = {
        at,
        by: actor.name,
        actorId: actor.agentId,
        serverId: actor.serverId,
        operation: q.op,
      };
      if (q.op === "merge") return merge(sql, t, lookup(sql, requireText(q.into, "into")), audit);
      return save(sql, t, audit);
    });
    this.changed([result]);
    return [result];
  }
  app(cmd: TopicCommand, author: UserMessageAuthor, at = new Date().toISOString()): Topic[] {
    const audit = {
      at,
      by: "Vaibhav",
      actorId: author.accountId,
      operation: cmd.op === "answer" ? cmd.choice : cmd.op,
    };
    const result = this.db.write((sql) => {
      if (cmd.op === "merge")
        return [
          merge(
            sql,
            lookup(sql, cmd.from.id, cmd.from.revision),
            lookup(sql, cmd.into.id, cmd.into.revision),
            audit,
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
          return save(sql, t, audit);
        }
        if (t.state === "settled" && cmd.op !== "message") throw new Error("Already settled");
        const ask = t.proposal;
        const to = cmd.op === "message" ? t.owner : (ask?.asker ?? t.assignee ?? t.owner);
        checkDecision(t, cmd);
        const messageId = randomUUID();
        let text: string;
        let approval = false;
        if (cmd.op === "message") {
          requireText(cmd.text, "message");
          text = cmd.text;
          addSource(t, to, {
            agentId: to.agentId,
            serverId: to.serverId,
            itemId: messageId,
            at,
            fromTopic: true,
            author: "user",
            preview: text,
          });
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
          const closedBy = cmd.op === "close" ? "Closed by Vaibhav" : "Dropped by Vaibhav";
          text = `${closedBy}. Do not proceed. The topic is already closed; no further action is needed.`;
          cancelPendingApproval(sql, t);
          finish(t, "dropped", t.line, at);
          t.outcomes.at(-1)!.closedBy = closedBy;
        }
        const dispatch: Dispatch = {
          id: messageId,
          topic: t.id,
          to,
          text:
            cmd.op === "message"
              ? text
              : `[Topic ${t.id}]\nTopic context: ${JSON.stringify({ title: t.title })}\n${text}`,
          context: cmd.op === "message" ? replyContext(t) : undefined,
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
        t.delivery = `Waiting for ${to.name}`;
        if (cmd.op === "message") return save(sql, t, audit, false);
        t.updatedAt = at;
        t.proposal = null;
        t.rank = null;
        return save(sql, t, audit);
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
  delivered(job: Dispatch, recovery?: Dispatch, threadSource?: TopicSource) {
    const updated = this.db.write((sql) => {
      const t = lookup(sql, job.topic);
      const source = t.sources.find((s) => s.fromTopic && s.itemId === job.id);
      if (recovery) {
        if (source) {
          source.itemId = recovery.id;
          source.agentId = recovery.to.agentId;
          source.serverId = recovery.to.serverId;
          addSource(t, recovery.to, source);
        }
        sql.run(
          "UPDATE topics_outbox SET id=?,payload=? WHERE id=? AND phase='pending'",
          recovery.id,
          JSON.stringify(recovery),
          job.id,
        );
        t.delivery = "Owner unavailable · Wren is helping";
      } else {
        if (source && threadSource) Object.assign(source, threadSource);
        sql.run("UPDATE topics_outbox SET phase='delivered' WHERE id=?", job.id);
        if (!sql.get("SELECT 1 FROM topics_outbox WHERE topic=? AND phase='pending'", t.id))
          t.delivery = job.recovery ? "Sent to Wren for recovery" : null;
      }
      return save(
        sql,
        t,
        { at: new Date().toISOString(), by: "Paseo", actorId: "daemon", operation: "delivery" },
        false,
      );
    });
    this.changed([updated]);
  }
}
