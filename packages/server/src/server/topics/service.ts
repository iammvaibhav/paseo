import { randomUUID } from "node:crypto";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import {
  TopicToolSchema,
  type Topic,
  type TopicAgent,
  type TopicQuery,
  type TopicResult,
  type TopicSource,
  type TopicToolInput,
} from "@getpaseo/protocol/topics";
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { ProjectedTimelineRow } from "../agent/timeline-projection.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { AgentMessageDelivery } from "../agent/agent-messages/delivery.js";
import { TOPIC_INSTRUCTIONS } from "../agent/system-prompt.js";
import type { RegisterToolFn } from "../agent/tools/fleet-control-tools.js";
import type { DocThreadStore } from "../doc-threads/store.js";
import type { DaemonDatabase } from "../database/index.js";
import type { MemoryItem } from "../memory/types.js";
import { TopicStore, type Dispatch } from "./store.js";

const WREN = "fc4eb98f-bd6b-4ff8-b771-a3e4ffc79e29";
interface Dependencies {
  database: DaemonDatabase;
  serverId: string;
  host: string;
  hub: boolean;
  logger: Logger;
  peer: (serverId?: string) => DaemonClient | null;
  manager: Pick<AgentManager, "findDeliveryEvidence" | "walkTimelineBack" | "describeTimeline">;
  storage: Pick<AgentStorage, "get">;
  project: (workspaceId: string) => Promise<string | null>;
  queue: () => AgentMessageDelivery;
  threads: DocThreadStore | null;
  index: (item: MemoryItem) => void;
}
function sourceOfRow({ item, seqStart, timestamp }: ProjectedTimelineRow, messageId?: string) {
  if (
    item.type === "tool_call" &&
    item.agentMessage?.event === "message" &&
    (!messageId || messageId === item.callId)
  ) {
    return { itemId: `seq:${seqStart}`, at: timestamp, seq: seqStart };
  }
  if (item.type !== "user_message" && !(item.type === "assistant_message" && messageId))
    return null;
  const itemId =
    item.type === "user_message" ? (item.clientMessageId ?? item.messageId) : item.messageId;
  if (messageId && itemId !== messageId && item.messageId !== messageId) return null;
  return { itemId: itemId || `seq:${seqStart}`, at: timestamp, seq: seqStart };
}

export class TopicService {
  private store: TopicStore | null;
  private timer: NodeJS.Timeout | undefined;
  private delivering = new Set<string>();
  private listeners = new Set<() => void>();
  readonly hub: boolean;
  constructor(private deps: Dependencies) {
    this.hub = deps.hub;
    this.store = deps.hub
      ? new TopicStore(deps.database, (items) => {
          for (const notify of this.listeners) notify();
          for (const t of items) this.index(t);
          this.flush();
        })
      : null;
  }
  start() {
    if (!this.store) return;
    for (const t of this.store.snapshot().items ?? []) this.index(t);
    this.timer = setInterval(() => this.flush(), 5000);
    this.timer.unref();
    this.flush();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const notify of this.listeners) notify();
  }
  private index(t: Topic) {
    const fields = {
      kind: "topic" as const,
      host: t.owner.host,
      agent_id: t.owner.agentId,
      project: t.owner.project,
      url: `paseo://topics/${t.id}`,
      ts: Date.parse(t.updatedAt),
    };
    try {
      this.deps.index({
        ...fields,
        id: `topic:${t.id}`,
        title: t.title,
        text: [
          `${t.state}: ${t.line}`,
          ...t.facts,
          ...(t.mergedFacts ?? []),
          ...t.outcomes.map((o) => `${o.at} ${o.kind}: ${o.line}`),
          ...t.agents.map((a) => `${a.name} · ${a.host} · ${a.project}`),
        ].join("\n"),
        meta: { agent_name: t.owner.name, state: t.state, agents: t.agents.map((a) => a.agentId) },
      });
      for (const id of t.aliases)
        this.deps.index({
          ...fields,
          id: `topic:${id}`,
          title: "Merged topic",
          text: `See topic:${t.id}`,
        });
    } catch (err) {
      this.deps.logger.warn({ err }, "Could not queue topic index update");
    }
  }
  async invoke(query: TopicQuery, author?: UserMessageAuthor): Promise<TopicResult> {
    if (query.kind === "receipt")
      return { receipt: await this.receipt(query.agentId, query.messageId) };
    const store = this.store;
    if (!store) throw new Error("Topics are stored on the hub");
    if (query.kind === "agent") return { items: store.agent(query) };
    if (!author || author.accountId !== "owner") throw new Error("Open Topics in your Paseo app");
    if (query.kind === "app") return { items: store.app(query.command, author) };
    const snapshot = store.snapshot(query.since);
    if (query.since !== snapshot.cursor) return snapshot;
    const { promise, resolve } = Promise.withResolvers<void>();
    const ready = () => {
      clearTimeout(timer);
      this.listeners.delete(ready);
      resolve();
    };
    const timer = setTimeout(ready, 20_000);
    this.listeners.add(ready);
    await promise;
    return this.timer ? store.snapshot(query.since) : snapshot;
  }
  async agent(agentId: string, input: TopicToolInput) {
    const { storage, serverId, host, project } = this.deps;
    const agent = await storage.get(agentId);
    if (!agent) throw new Error("No calling agent");
    const actor: TopicAgent = {
      agentId,
      serverId,
      host,
      name: (agent.title || agent.name || agentId).slice(0, 300),
      project: ((agent.workspaceId && (await project(agent.workspaceId))) || "No project").slice(
        0,
        300,
      ),
    };
    const source = input.op === "list" ? undefined : await this.source(agentId, input);
    const query: TopicQuery = { kind: "agent", actor, input, source };
    if (this.store) return this.store.agent(query);
    const peer = this.deps.peer();
    if (!peer?.hostFeatures()?.topics)
      throw new Error("Topics hub unavailable. Reopen the list before retrying.");
    return (await peer.syncTopics(query)).items ?? [];
  }
  private async source(agentId: string, input: TopicToolInput): Promise<TopicSource> {
    const { threads, serverId, manager } = this.deps;
    const fork = threads?.listForks().find((f) => f.agentId === agentId);
    const threadSource = (threadId: string): TopicSource => {
      const thread = threads?.getThreadRecord(threadId);
      if (!thread || (thread.agentId !== agentId && thread.forkAgentId !== agentId))
        throw new Error("The thread does not belong to this agent");
      const message = input.messageId
        ? thread.messages.find((m) => m.id === input.messageId)
        : (thread.messages.findLast((m) => m.author === "user") ?? thread.messages.at(-1));
      if (!message?.id) throw new Error("Thread message not found");
      return {
        serverId,
        agentId: thread.agentId,
        itemId: thread.subject?.itemId || threadId,
        threadId,
        commentId: message.id,
        at: message.ts,
        ...thread.subject?.cursor,
      };
    };
    if (input.threadId || fork) return threadSource(input.threadId ?? fork!.threadId);
    const head = await manager.describeTimeline(agentId);
    for await (const row of manager.walkTimelineBack(agentId, { expected: head, batchSize: 32 })) {
      const { item } = row;
      if (item.type === "tool_call" && item.name === "answered_in_thread" && !input.messageId) {
        const ids = item.metadata?.threadIds;
        if (
          Array.isArray(ids) &&
          ids.length === 1 &&
          typeof ids[0] === "string" &&
          !item.metadata?.artifact
        )
          return threadSource(ids[0]);
      }
      const message = sourceOfRow(row, input.messageId);
      if (message) return { ...message, serverId, agentId, epoch: head.epoch };
    }
    throw new Error("No matching discussion message");
  }
  private async receipt(
    agentId: string,
    messageId: string,
  ): Promise<NonNullable<TopicResult["receipt"]>> {
    const record = await this.deps.storage.get(agentId);
    if (!record) return "missing";
    const queue = await this.deps.queue().list(agentId);
    if (queue.items.some((m) => m.id === messageId)) return queue.held ? "held" : "queued";
    const evidence = await this.deps.manager.findDeliveryEvidence(agentId, {
      messageIds: [messageId],
      callIds: [],
    });
    if (evidence.matches.length) return "received";
    return record.lastStatus === "error" ? "failed" : "absent";
  }
  private flush() {
    if (!this.timer || !this.store) return;
    for (const job of this.store.pending()) {
      if (this.delivering.has(job.topic)) continue;
      this.delivering.add(job.topic);
      void this.deliver(job)
        .catch((err) =>
          this.deps.logger.warn({ err, topic: job.topic }, "Topic reply still pending"),
        )
        .finally(() => this.delivering.delete(job.topic));
    }
  }
  private async deliver(job: Dispatch) {
    const agentId = job.to.agentId;
    const local = job.to.serverId === this.deps.serverId;
    const peer = local ? null : this.deps.peer(job.to.serverId);
    if (!local && (!peer?.isConnected || !peer.hostFeatures()?.topicsPeer)) return;
    const status = peer
      ? (await peer.syncTopics({ kind: "receipt", agentId, messageId: job.id })).receipt
      : await this.receipt(agentId, job.id);
    if (!this.timer || !this.store || !this.store.isPending(job.id)) return;
    if (status === "received") {
      this.store.delivered(job);
      return;
    }
    if (status === "queued" || !status) return;
    if (status === "failed" || status === "missing" || status === "held") {
      if (job.recovery || agentId === WREN) return;
      this.store.delivered(job, {
        ...job,
        id: randomUUID(),
        recovery: true,
        to: {
          ...job.to,
          agentId: WREN,
          serverId: this.deps.serverId,
          name: "Wren",
          host: this.deps.host,
        },
        text: `[Topic ${job.topic}] The original agent is unavailable. Recover this message; do not execute an approval intended for another agent.\n${job.text}`,
      });
      return;
    }
    if (peer)
      await peer.sendAgentMessage(agentId, job.text, {
        messageId: job.id,
        activeTurnBehavior: "queue",
      });
    else
      await this.deps.queue().enqueue({
        recipientId: agentId,
        author: job.author,
        messageId: job.id,
        text: job.text,
        activeTurnBehavior: "queue",
        unarchive: true,
      });
  }
}

export function registerTopicTool(
  register: RegisterToolFn,
  service: TopicService | null | undefined,
  agentId?: string,
) {
  if (!service) return;
  register<TopicToolInput>(
    "topic",
    { title: "Topics", description: TOPIC_INSTRUCTIONS, inputSchema: TopicToolSchema.shape },
    async (input) => {
      if (!agentId) throw new Error("Topics require a calling agent");
      const result = await service.agent(agentId, input);
      const topics =
        input.op === "list" && !input.id
          ? result.map(({ id, title, line, state, revision, owner }) => ({
              id,
              title,
              line,
              state,
              revision,
              owner: owner.name,
              host: owner.host,
            }))
          : result;
      return {
        content: [{ type: "text", text: JSON.stringify(topics) }],
        structuredContent: { topics },
      };
    },
  );
}
