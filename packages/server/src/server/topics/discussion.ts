import { readTopicMessage, type TopicPlace, type TopicSource } from "@getpaseo/protocol/topics";
import { isThreadClosing, isThreadQuestion } from "@getpaseo/protocol/doc-threads/closing";
import type { AgentManager } from "../agent/agent-manager.js";
import type { ProjectedTimelineRow } from "../agent/timeline-projection.js";
import type { DocThreadStore } from "../doc-threads/store.js";

type Message = TopicPlace["messages"][number];
export function unavailablePlace(source: TopicSource): TopicPlace {
  return {
    source,
    unavailable: true,
    messages: source.preview
      ? [{ author: source.author ?? "user", body: source.preview, ts: source.at }]
      : [],
  };
}

function visible({ item, timestamp: ts, seqStart }: ProjectedTimelineRow): Message | null {
  const id = String(seqStart);
  if (item.type === "user_message" && item.classification !== "machinery")
    return { id, author: "user", body: readTopicMessage(item.text)?.text ?? item.text, ts };
  if (item.type === "assistant_message" && !isThreadClosing(item.text))
    return { id, author: "agent", body: item.text, ts };
  if (item.type === "tool_call" && item.agentMessage?.event === "message")
    return {
      id,
      author: "agent",
      body: item.agentMessage.sender.display?.text ?? item.agentMessage.text,
      ts,
    };
  return null;
}

/** A turn can contain many steers. Do not cross another question, even within the same turn. */
function adjacent(rows: ProjectedTimelineRow[], anchor: ProjectedTimelineRow, step: 1 | -1) {
  for (let i = rows.indexOf(anchor) + step; i >= 0 && i < rows.length; i += step) {
    const row = rows[i]!;
    if (anchor.turnId && row.turnId && row.turnId !== anchor.turnId) break;
    const { item } = row;
    if (item.type === "tool_call" && (item.agentMessage || isThreadQuestion(item))) break;
    if (item.type === "user_message") return step === -1 ? visible(row) : null;
    if (item.type === "assistant_message") return step === 1 ? visible(row) : null;
  }
  return null;
}

export async function readPlace(
  manager: AgentManager,
  threads: DocThreadStore | null,
  source: TopicSource,
): Promise<TopicPlace> {
  const { threadId, agentId, seq, epoch } = source;
  if (threadId) {
    const thread = threads?.getThreadRecord(threadId);
    if (!thread || thread.agentId !== agentId) return unavailablePlace(source);
    return { source, messages: thread.messages };
  }
  if (!epoch || !seq) return unavailablePlace(source);
  const page = await manager.fetchTimeline(agentId, {
    direction: "before",
    cursor: { epoch, seq: seq + 1 },
    limit: 32,
  });
  if (page.epoch !== epoch) return unavailablePlace(source);
  const anchor = page.rows.find((r) => r.seqStart === seq);
  const message = anchor && visible(anchor);
  if (!anchor || !message) return unavailablePlace(source);
  if (anchor.item.type === "assistant_message") {
    const question = adjacent(page.rows, anchor, -1);
    return { source, messages: question ? [question, message] : [message] };
  }
  const next = await manager.fetchTimeline(agentId, {
    direction: "after",
    cursor: { epoch, seq: anchor.seqEnd },
    limit: 48,
  });
  const answer = next.epoch === epoch ? adjacent([anchor, ...next.rows], anchor, 1) : null;
  return { source, messages: answer ? [message, answer] : [message] };
}
