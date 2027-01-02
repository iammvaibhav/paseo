import type { Topic, TopicEvent } from "@getpaseo/protocol/topics";
import type { ReadSql } from "../database/index.js";

/** Stored only on the history snapshot. The preceding snapshot for this id is the before image. */
export interface TopicAudit {
  at: string;
  by: string;
  actorId: string;
  serverId?: string;
  operation: string;
  merged?: string;
}

type Snapshot = Topic & { audit?: TopicAudit };
function events(t: Snapshot, previous: Snapshot | undefined): TopicEvent[] {
  const audit = t.audit;
  const result: TopicEvent[] = [];
  const at = audit?.at ?? t.updatedAt;
  function add(
    kind: TopicEvent["kind"],
    line: string,
    action?: TopicEvent["action"],
    by = audit?.by,
    when = at,
  ) {
    result.push({ kind, line, at: when, by, action });
  }
  if (!previous) add("created", t.title, undefined, t.owner.name, t.createdAt);
  if (audit?.operation === "merge") {
    add("merged", audit.merged ?? t.title);
    return result;
  }
  if (audit?.operation === "delivery" || audit?.operation === "message") return result;
  proposalEvents(t, previous, add);
  stateEvents(t, previous, add);
  return result;
}
type Add = (
  kind: TopicEvent["kind"],
  line: string,
  action?: TopicEvent["action"],
  by?: string,
  at?: string,
) => void;
function proposalEvents(t: Snapshot, previous: Snapshot | undefined, add: Add) {
  const old = previous?.proposal;
  const ask = t.proposal;
  const audit = t.audit;
  const withdrawal = t.withdrawals?.at(-1);
  if (withdrawal && t.withdrawals?.length !== previous?.withdrawals?.length)
    add("withdrawn", withdrawal.reason, undefined, withdrawal.by, withdrawal.at);
  if (ask && ask.id !== old?.id)
    add(old ? "changed" : "asked", ask.question, ask.action, ask.asker.name);
  if (audit?.operation === "approve" && old) add("approved", old.question, old.action);
  if (audit?.operation === "later") add("later", old?.question ?? t.title);
}
function stateEvents(t: Snapshot, previous: Snapshot | undefined, add: Add) {
  if (previous?.state === "settled" && t.state !== "settled") add("reopened", t.line);
  const ask = t.proposal;
  if (t.state === "waiting" && (previous?.state !== "waiting" || previous.line !== t.line))
    add("waiting", t.line);
  if (
    t.state === "needs_you" &&
    !ask &&
    (previous?.state !== "needs_you" || previous.line !== t.line)
  )
    add("failed", t.line);
  if (t.state === "settled") outcomeEvent(t, previous, add);
}
function outcomeEvent(t: Snapshot, previous: Snapshot | undefined, add: Add) {
  const outcome = t.outcomes.at(-1);
  if (
    outcome &&
    t.state === "settled" &&
    (previous?.state !== "settled" || previous.outcomes.at(-1)?.line !== outcome.line)
  ) {
    if (previous?.state === "settled") add("settled", outcome.line);
    else if (outcome.closedBy || outcome.line === "Closed by Vaibhav")
      add(
        outcome.closedBy === "Dropped by Vaibhav" ? "dropped" : "closed",
        previous?.line ?? outcome.line,
        undefined,
        "Vaibhav",
        outcome.at,
      );
    else add("settled", outcome.line, undefined, t.audit?.by, outcome.at);
  }
}

/** Never infer an approval from a status line or from a transition into Working. */
export function readActivity(sql: ReadSql, topic: Topic) {
  const previous = new Map<string, Snapshot>();
  const result: TopicEvent[] = [];
  const rows = sql.all<{ record: string }>(
    `SELECT record FROM topics_history WHERE id=? OR id IN (SELECT value FROM json_each(?)) ORDER BY seq`,
    topic.id,
    JSON.stringify(topic.aliases),
  );
  for (const row of rows) {
    const t = JSON.parse(row.record) as Snapshot;
    result.push(...events(t, previous.get(t.id)));
    previous.set(t.id, t);
  }
  return result.toReversed();
}
