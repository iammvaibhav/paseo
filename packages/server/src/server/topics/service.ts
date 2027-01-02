import { randomUUID } from "node:crypto";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import {
  TopicToolSchema,
  readTopicMessage,
  topicPlaces,
  type TopicPlace,
  type Topic,
  type TopicAgent,
  type TopicQuery,
  type TopicResult,
  type TopicSource,
  type TopicToolInput,
} from "@getpaseo/protocol/topics";
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import { AgentTurnBusyError, sendPromptToAgent } from "../agent/agent-prompt.js";
import type { DocThreadsService } from "../doc-threads/service.js";
import type { ProjectedTimelineRow } from "../agent/timeline-projection.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { AgentMessageDelivery } from "../agent/agent-messages/delivery.js";
import { TOPIC_INSTRUCTIONS } from "../agent/system-prompt.js";
import type { RegisterToolFn } from "../agent/tools/fleet-control-tools.js";
import type { DocThreadStore } from "../doc-threads/store.js";
import type { DaemonDatabase } from "../database/index.js";
import type { MemoryItem } from "../memory/types.js";
import { TopicStore, type Dispatch } from "./store.js";
import { readPlace, unavailablePlace } from "./discussion.js";

const WREN = "fc4eb98f-bd6b-4ff8-b771-a3e4ffc79e29";
interface Dependencies {
  database: DaemonDatabase;
  serverId: string;
  host: string;
  hub: boolean;
  logger: Logger;
  peer: (serverId?: string) => DaemonClient | null;
  manager: AgentManager;
  storage: AgentStorage;
  threadService: DocThreadsService | null;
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
    return {
      itemId: `seq:${seqStart}`,
      at: timestamp,
      seq: seqStart,
      author: "agent" as const,
      preview: (item.agentMessage.sender.display?.text ?? item.agentMessage.text).slice(0, 320),
    };
  }
  if (item.type !== "user_message" && !(item.type === "assistant_message" && messageId))
    return null;
  const itemId =
    item.type === "user_message" ? (item.clientMessageId ?? item.messageId) : item.messageId;
  if (messageId && itemId !== messageId && item.messageId !== messageId) return null;
  const body = readTopicMessage(item.text)?.text ?? item.text;
  return {
    itemId: itemId || `seq:${seqStart}`,
    at: timestamp,
    seq: seqStart,
    author: item.type === "user_message" ? ("user" as const) : ("agent" as const),
    preview: body.slice(0, 320),
  };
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
          ...(t.description ? [t.description] : []),
          `${t.state}: ${t.line}`,
          ...t.facts,
          ...(t.mergedFacts ?? []),
          ...t.outcomes.map((o) => `${o.at} ${o.kind}: ${o.line}`),
          ...(this.store?.activity(t) ?? [])
            .filter(
              (e) =>
                e.kind === "approved" ||
                e.kind === "withdrawn" ||
                e.kind === "later" ||
                e.kind === "dropped" ||
                e.kind === "closed",
            )
            .map(
              (e) =>
                `${e.at} ${e.kind}: ${e.line}${e.action ? ` ${JSON.stringify(e.action)}` : ""}`,
            ),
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
  private async discussion(topic: Topic): Promise<TopicPlace[]> {
    const result: TopicPlace[] = [];
    for (const source of topicPlaces(topic.sources)) {
      if (source.fromTopic && !source.threadId) {
        result.push(unavailablePlace(source));
        continue;
      }
      const peer = source.serverId === this.deps.serverId ? null : this.deps.peer(source.serverId);
      try {
        if (source.serverId === this.deps.serverId)
          result.push(await readPlace(this.deps.manager, this.deps.threads, source));
        else if (peer?.isConnected && peer.hostFeatures()?.topicThreads) {
          const response = await peer.syncTopics({ kind: "place", source });
          result.push(response.discussion?.[0] ?? unavailablePlace(source));
        } else result.push(unavailablePlace(source));
      } catch (error) {
        this.deps.logger.warn(
          { err: error, topicId: topic.id },
          "Could not read a linked discussion",
        );
        result.push(unavailablePlace(source));
      }
    }
    return result;
  }
  async invoke(query: TopicQuery, author?: UserMessageAuthor): Promise<TopicResult> {
    if (query.kind === "place") {
      if (query.source.serverId !== this.deps.serverId) throw new Error("Wrong discussion host");
      return { discussion: [await readPlace(this.deps.manager, this.deps.threads, query.source)] };
    }
    if (query.kind === "thread") return this.thread(query);
    return this.onHubOrReceipt(query, author);
  }
  private async thread(query: Extract<TopicQuery, { kind: "thread" }>): Promise<TopicResult> {
    const { threads, threadService, serverId } = this.deps;
    if (!threads || !threadService) throw new Error("Thread service unavailable");
    const saved = await threadService.postTopicMessage(query);
    const thread = threads.getThreadRecord(saved.threadId)!;
    return {
      threadSource: {
        ...saved,
        serverId,
        agentId: thread.agentId,
        answeringAgentId: query.agentId,
        itemId: thread.subject?.itemId || thread.id,
        ...thread.subject?.cursor,
        at: thread.messages.find((m) => m.id === saved.commentId)!.ts,
      },
    };
  }
  private async onHubOrReceipt(
    query: Exclude<TopicQuery, { kind: "place" | "thread" }>,
    author?: UserMessageAuthor,
  ): Promise<TopicResult> {
    if (query.kind === "receipt")
      return { receipt: await this.receipt(query.agentId, query.messageId) };
    const store = this.store;
    if (!store) throw new Error("Topics are stored on the hub");
    if (query.kind === "agent") {
      const items = store.agent(query);
      return query.input.op === "list" && query.input.id && items[0]
        ? { items, discussion: await this.discussion(items[0]), activity: store.activity(items[0]) }
        : { items };
    }
    if (!author || author.accountId !== "owner") throw new Error("Open Topics in your Paseo app");
    if (query.kind === "app") return { items: store.app(query.command, author) };
    if (query.activityId) return { activity: store.activity(store.get(query.activityId)) };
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
    const peer = this.store ? null : this.deps.peer();
    if (!this.store && !peer?.hostFeatures()?.topics)
      throw new Error("Topics hub unavailable. Reopen the list before retrying.");
    const {
      items = [],
      discussion,
      activity,
    } = peer ? await peer.syncTopics(query) : await this.invoke(query);
    if (discussion && items[0]) Object.assign(items[0], { discussion, activity });
    return items;
  }
  private async source(agentId: string, input: TopicToolInput): Promise<TopicSource | undefined> {
    const { threads, serverId, manager } = this.deps;
    const fork = threads?.listForks().find((f) => f.agentId === agentId);
    const threadSource = (threadId: string, inferred = false): TopicSource | undefined => {
      const thread = threads?.getThreadRecord(threadId);
      if (!thread || (thread.agentId !== agentId && thread.forkAgentId !== agentId)) {
        if (inferred) return;
        throw new Error("The thread does not belong to this agent");
      }
      const message = input.messageId
        ? thread.messages.find((m) => m.id === input.messageId)
        : (thread.messages.findLast((m) => m.author === "user") ?? thread.messages.at(-1));
      if (!message?.id) {
        if (inferred) return;
        throw new Error("Thread message not found");
      }
      return {
        serverId,
        agentId: thread.agentId,
        itemId: thread.subject?.itemId || threadId,
        threadId,
        commentId: message.id,
        answeringAgentId: agentId,
        author: message.author,
        preview: message.body.slice(0, 320),
        at: message.ts,
        ...thread.subject?.cursor,
      };
    };
    if (input.threadId) return threadSource(input.threadId);
    if (fork) return threadSource(fork.threadId);
    const head = await manager.describeTimeline(agentId);
    for await (const row of manager.walkTimelineBack(agentId, { expected: head, batchSize: 32 })) {
      const { item } = row;
      if (item.type === "tool_call" && item.name === "answered_in_thread" && !input.messageId) {
        const ids = item.metadata?.threadIds;
        // A steer is not the parent turn. Never fall through to an older prompt
        // when we cannot identify which discussion caused this call.
        if (
          !Array.isArray(ids) ||
          ids.length !== 1 ||
          typeof ids[0] !== "string" ||
          item.metadata?.artifact
        )
          return;
        return threadSource(ids[0], true);
      }
      if (item.type === "user_message" && !input.messageId) {
        const topic = readTopicMessage(item.text);
        if (topic && topic.id !== input.id) return;
      }
      const message = sourceOfRow(row, input.messageId);
      if (message) return { ...message, serverId, agentId, epoch: head.epoch };
    }
    if (input.messageId) throw new Error("No matching discussion message");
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
        .finally(() => {
          this.delivering.delete(job.topic);
          // A second question can arrive before the first one has a thread id.
          if (this.timer && this.store && !this.store.isPending(job.id)) this.flush();
        });
    }
  }
  private async ask(job: Dispatch, peer: DaemonClient | null, context: string) {
    if (peer && !peer.hostFeatures()?.topicThreads) return;
    const topic = this.store!.get(job.topic);
    const sameRecipient = (s: TopicSource) =>
      s.serverId === job.to.serverId && (s.answeringAgentId ?? s.agentId) === job.to.agentId;
    const anchor =
      topic.sources.find((s) => s.threadId && sameRecipient(s)) ??
      topic.sources.find((s) => !s.fromTopic && sameRecipient(s));
    const query: TopicQuery = {
      kind: "thread",
      agentId: job.to.agentId,
      messageId: job.id,
      title: topic.title,
      body: job.text,
      context,
      anchor,
    };
    const result = peer ? await peer.syncTopics(query) : await this.invoke(query);
    if (result.threadSource && this.timer && this.store?.isPending(job.id))
      this.store.delivered(job, undefined, result.threadSource);
  }

  private async steer(job: Dispatch, peer: DaemonClient | null) {
    const agentId = job.to.agentId;
    if (peer) {
      await peer.sendAgentMessage(agentId, job.text, {
        messageId: job.id,
        activeTurnBehavior: "steer",
        dispatchMode: "steer",
      });
      return;
    }
    const { manager, storage, logger, queue } = this.deps;
    try {
      // A direct steer leaves deliberately queued work for the next turn.
      await sendPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        logger,
        agentMessages: queue(),
        agentId,
        prompt: job.text,
        messageId: job.id,
        identity: { author: job.author },
        activeTurnBehavior: "steer",
        replaceRunning: false,
        runOptions: { turnOrigin: "app" },
      });
    } catch (error) {
      if (!(error instanceof AgentTurnBusyError)) throw error;
      // The hub's durable outbox retries once this non-steerable provider is idle.
    }
  }

  private async confirm(job: Dispatch, peer: DaemonClient | null) {
    const agentId = job.to.agentId;
    if (!this.timer || !this.store?.isPending(job.id)) return;
    const confirmed = peer
      ? (await peer.syncTopics({ kind: "receipt", agentId, messageId: job.id })).receipt
      : await this.receipt(agentId, job.id);
    if (confirmed === "received" && this.timer && this.store.isPending(job.id))
      this.store.delivered(job);
  }

  private recover(job: Dispatch) {
    if (job.recovery || job.to.agentId === WREN) return;
    this.store!.delivered(job, {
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
      text: job.context
        ? job.text
        : `[Topic ${job.topic}]\nThe original agent is unavailable. Recover this message; do not execute an approval intended for another agent.\n${readTopicMessage(job.text)?.text ?? job.text}`,
    });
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
      return this.recover(job);
    }
    if (job.context) return this.ask(job, peer, job.context);
    await this.steer(job, peer);
    await this.confirm(job, peer);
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
      const linkId = input.id?.match(/paseo:\/\/topics\/([a-f0-9-]{36})/i)?.[1];
      const result = await service.agent(agentId, linkId ? { ...input, id: linkId } : input);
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
