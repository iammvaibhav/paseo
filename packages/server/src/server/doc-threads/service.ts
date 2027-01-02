import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { docThreadState, isWaitingForReply } from "@getpaseo/protocol/doc-threads/state";
import type {
  DocThread,
  DocThreadAnchor,
  DocThreadAnswerer,
  DocThreadMessage,
  DocThreadPlacement,
  DocThreadRecipient,
  DocThreadSubject,
} from "@getpaseo/protocol/doc-threads/types";
import { expandTilde } from "../../utils/path.js";
import { DocThreadSubjectSchema } from "@getpaseo/protocol/doc-threads/types";
import { countMessageMatches, createTimelineSearchPattern } from "../agent/timeline/index.js";
import type { SessionInboundMessage } from "../messages.js";
import type { TopicQuery } from "@getpaseo/protocol/topics";
import {
  describePlace,
  DocThreadsDelivery,
  formatThreadSummary,
  introduceFork,
  isOnWholeChat,
  questionLabel,
  hasGoneToFork,
  summaryRequest,
  type DocThreadsAgentRunner,
} from "./delivery.js";
import type { ThreadForkEvents, ThreadForkRegistry, ThreadForks } from "./forks.js";
import { placeInMessage, type MessagePlace, type ThreadMessage } from "./message-place.js";
import { placeAnchor, withContext } from "./placement.js";
import { FORK_START, newDocThreadId, type DocThreadRecord, type DocThreadStore } from "./store.js";

/** Larger files are not text a person comments on line by line. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

type RequestFields<T extends SessionInboundMessage["type"]> = Omit<
  Extract<SessionInboundMessage, { type: T }>,
  "type" | "requestId"
>;

export type ListDocThreadsInput = RequestFields<"doc_threads.list.request">;
export type CreateDocThreadInput = RequestFields<"doc_threads.create.request">;
export type ReplyDocThreadInput = RequestFields<"doc_threads.reply.request">;
export type ResolveDocThreadInput = RequestFields<"doc_threads.resolve.request">;
export type SendAllDocThreadsInput = RequestFields<"doc_threads.send_all.request">;
export type SendThreadSummaryInput = RequestFields<"doc_threads.send_summary.request">;

export type DocThreadsErrorCode = "not_found" | "invalid";

export class DocThreadsError extends Error {
  constructor(
    readonly code: DocThreadsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DocThreadsError";
  }
}

export interface DocThreadChangedEvent {
  agentId: string;
  path?: string;
  threadIds: string[];
}

/** A piece of an answer while the agent writes it. */
export interface DocThreadAnsweringEvent {
  agentId: string;
  threadId: string;
  offset: number;
  text: string;
}

export interface DocThreadsAgentLookup {
  /** Null when this host does not own the agent. */
  getAgentWorkspace(agentId: string): Promise<{ workspaceId: string; cwd: string } | null>;
  getAgentTitle(agentId: string): Promise<string | null>;
  /** The message a thread is on; null when it is not there any more. */
  getMessage(agentId: string, subject: DocThreadSubject): Promise<ThreadMessage | null>;
  /** Whether a read-only copy of the agent can answer in its place. */
  /** Why no fork of it can answer; null when one can. */
  forkRefusal(agentId: string): Promise<string | null>;
  /** Agents on this host a person can talk to, the most recently used first. */
  listAgents(): Promise<Array<DocThreadRecipient & { cwd: string }>>;
}

export interface DocThreadsServiceOptions {
  store: DocThreadStore;
  agents: DocThreadsAgentLookup;
  runner: DocThreadsAgentRunner;
  createForks(input: {
    registry: ThreadForkRegistry;
    events: ThreadForkEvents;
  }): Pick<ThreadForks, "send" | "ask" | "remove" | "needsPermission" | "isBusy">;
  now?: () => string;
  logger: Logger;
}

/**
 * Business rules of doc threads over DocThreadStore. Every mutation bumps
 * updated_at and notifies onChange after commit; bootstrap fans that out as
 * `doc_threads.changed`.
 */
export class DocThreadsService {
  private readonly store: DocThreadStore;
  private readonly agents: DocThreadsAgentLookup;
  private readonly runner: DocThreadsAgentRunner;
  private readonly forks: ReturnType<DocThreadsServiceOptions["createForks"]>;
  private readonly delivery: DocThreadsDelivery;
  private readonly now: () => string;
  private readonly logger: Logger;
  private readonly changeListeners = new Set<(event: DocThreadChangedEvent) => void>();
  private readonly answeringListeners = new Set<(event: DocThreadAnsweringEvent) => void>();

  constructor(options: DocThreadsServiceOptions) {
    this.store = options.store;
    this.agents = options.agents;
    this.now = options.now ?? (() => new Date().toISOString());
    this.logger = options.logger.child({ module: "doc-threads" });
    this.runner = options.runner;
    this.delivery = new DocThreadsDelivery(
      options.runner,
      { send: (message) => this.forks.send(message) },
      {
        thread: (threadId) => this.store.getThreadRecord(threadId),
        answered: (threadId) => {
          const thread = this.store.getThreadRecord(threadId);
          return !thread || !isWaitingForReply(thread);
        },
        postAgentReply: (threadId, body) => {
          this.appendAgentReply(this.requireThread(threadId), body);
        },
        postForkReply: (threadId, body) => {
          this.append(this.requireThread(threadId), { author: "agent", body, ts: this.now() });
        },
        changed: (threads) => {
          for (const thread of threads) this.changed(thread);
        },
        answering: ({ agentId, id: threadId }, offset, text) => {
          for (const listener of this.answeringListeners) {
            listener({ agentId, threadId, offset, text });
          }
        },
      },
      this.logger,
    );
    this.forks = options.createForks({
      registry: {
        all: () => this.store.listForks(),
        get: (threadId) => this.store.getFork(threadId),
        set: (threadId, agentId) => this.store.setFork(threadId, agentId),
      },
      events: this.delivery.forkEvents,
    });
  }

  onChange(listener: (event: DocThreadChangedEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  onAnswering(listener: (event: DocThreadAnsweringEvent) => void): () => void {
    this.answeringListeners.add(listener);
    return () => {
      this.answeringListeners.delete(listener);
    };
  }

  private changed(thread: DocThreadRecord): void {
    const event = {
      agentId: thread.agentId,
      ...(thread.subject ? {} : { path: thread.path }),
      threadIds: [thread.id],
    };
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn({ err: error }, "Doc threads change listener failed");
      }
    }
  }

  /** One location per thread. The box verifies the count in reading order, including late replies. */
  searchChat(agentId: string, query: string, epoch: string) {
    const hits = new Map<
      string,
      { threadId: string; itemId: string; seq?: number; count: number }
    >();
    if (!query.trim()) return [];
    const pattern = createTimelineSearchPattern(query);
    for (const message of this.store.chatMessages(agentId)) {
      const count = countMessageMatches(message.body, message.author === "agent", pattern);
      if (!count) continue;
      const hit = hits.get(message.id);
      if (hit) {
        hit.count += count;
        continue;
      }
      const { itemId, cursor } = DocThreadSubjectSchema.parse(JSON.parse(message.subject));
      hits.set(message.id, {
        threadId: message.id,
        itemId,
        count,
        ...(cursor?.epoch === epoch && cursor.seq >= 0 ? { seq: cursor.seq } : {}),
      });
    }
    return [...hits.values()];
  }

  async listThreads(input: ListDocThreadsInput): Promise<DocThread[]> {
    const all = input.agentId
      ? await this.listAgentThreads(input.agentId, input.path)
      : await this.listDirectoryThreads(input.cwd, input.path);
    const located =
      input.subjects && input.agentId ? all : all.filter(({ record }) => !record.subject);
    const texts = new Map<string, Promise<string | null>>();
    const readText = (filePath: string) => {
      if (input.content !== undefined && input.path) return Promise.resolve(input.content);
      let text = texts.get(filePath);
      if (!text) {
        text = readTextFile(filePath);
        texts.set(filePath, text);
      }
      return text;
    };
    return await Promise.all(
      located.map(async ({ record, filePath }) =>
        record.subject
          ? this.toWire(record)
          : this.toWire(record, filePath, placeRecord(record, await readText(filePath))),
      ),
    );
  }

  /** An agent's own threads. `where` says what the user selected, as the prompt did. */
  async listThreadsForAgent(
    agentId: string,
    threadPath: string | undefined,
  ): Promise<Array<DocThread & { where: string }>> {
    const threads = await this.listThreads({
      agentId,
      cwd: "",
      subjects: true,
      ...(threadPath ? { path: threadPath } : {}),
    });
    return threads.map((thread) =>
      Object.assign(thread, { where: describePlace(this.requireThread(thread.id)) }),
    );
  }

  private async listAgentThreads(
    agentId: string,
    threadPath: string | undefined,
  ): Promise<LocatedThread[]> {
    const owned = await this.requireOwnedAgent(agentId);
    const records = this.store.listThreadRecords({
      agentId,
      ...(threadPath ? { path: await normalizeThreadPath(threadPath, owned.cwd) } : {}),
    });
    return records.map((record) => ({ record, filePath: filePathOf(record) }));
  }

  /** Paths come back under `cwd` as the client wrote it, which may be a symlink. */
  private async listDirectoryThreads(
    cwd: string,
    threadPath: string | undefined,
  ): Promise<LocatedThread[]> {
    const root = path.resolve(cwd);
    const canonicalRoot = await canonicalPath(root);
    const file = threadPath ? path.resolve(root, expandTilde(threadPath)) : null;
    const canonicalFile = file ? await canonicalPath(file) : null;
    const located = await Promise.all(
      this.store.listAllThreadRecords().map(async (record): Promise<LocatedThread | null> => {
        const filePath = filePathOf(record);
        const canonical = await canonicalPath(filePath);
        if (file) return canonical === canonicalFile ? { record, filePath: file } : null;
        if (isInside(canonicalRoot, canonical)) {
          return { record, filePath: path.join(root, path.relative(canonicalRoot, canonical)) };
        }
        return (await canonicalPath(record.cwd)) === canonicalRoot ? { record, filePath } : null;
      }),
    );
    return located.filter((thread) => thread !== null);
  }

  async listRecipients(cwd: string): Promise<DocThreadRecipient[]> {
    const directory = await canonicalPath(path.resolve(cwd));
    const agents = await this.agents.listAgents();
    const directories = await Promise.all(agents.map((agent) => canonicalPath(agent.cwd)));
    return agents
      .filter((_agent, index) => directories[index] === directory)
      .map(({ cwd: _cwd, ...recipient }) => recipient);
  }

  async createThread(input: CreateDocThreadInput): Promise<DocThread> {
    if (input.answeredBy === "fork") await this.requireForks(input.agentId);
    if (isOnWholeChat(input) && input.answeredBy !== "fork") {
      throw new DocThreadsError("invalid", "Only a fork answers a thread without a selection");
    }
    const created = await this.insert(input, "user");
    if (!input.send || input.answeredBy !== "fork") {
      return await this.sendIfAsked(created, input.send);
    }
    const asked = this.delivery.askFork(created, {
      attachments: input.attachments,
      picked: input.providerSwitch,
    });
    if (isOnWholeChat(created)) {
      const error = await asked;
      if (error) {
        // The message goes back to the field it was written in.
        await this.discard(created);
        throw error;
      }
    }
    return await this.toWire(this.requireThread(created.id));
  }

  private async requireForks(agentId: string): Promise<void> {
    const refusal = await this.agents.forkRefusal(agentId);
    if (refusal) throw new DocThreadsError("invalid", refusal);
  }

  private async discard(thread: DocThreadRecord): Promise<void> {
    await this.forks.remove(thread.id);
    this.store.deleteThread(thread.id);
    this.changed(thread);
  }

  /** The hub can retry after a lost acknowledgement. The receipt and the user's
   * comment are one SQLite row; an already accepted question is never re-sent. */
  async postTopicMessage(input: Extract<TopicQuery, { kind: "thread" }>) {
    const { agentId, anchor, body, title, messageId } = input;
    const accepted = this.store.topicMessage(messageId);
    if (accepted) return accepted;
    let thread: DocThreadRecord;
    if (anchor?.threadId) {
      const existing = this.requireThread(anchor.threadId);
      if (existing.agentId !== agentId && existing.forkAgentId !== agentId)
        throw new DocThreadsError("invalid", "Wrong thread owner");
      thread = this.append(existing, { author: "user", body, ts: this.now() }, false, input);
    } else {
      const cursor =
        anchor?.epoch && anchor.seq ? { epoch: anchor.epoch, seq: anchor.seq } : undefined;
      thread = await this.insert(
        {
          agentId,
          body,
          topic: input,
          subject: { kind: "message", itemId: anchor?.itemId ?? messageId, title, cursor },
          anchor: {
            quote: anchor?.preview?.slice(0, 300).trim() || title,
            startLine: 1,
            endLine: 1,
          },
        },
        "user",
      );
    }
    // As in the composer, a failed send stays saved and offers Send again.
    void this.sendIfAsked(thread, true).catch((err) =>
      this.logger.warn({ err, threadId: thread.id }, "Topic thread delivery failed"),
    );
    return this.store.topicMessage(messageId)!;
  }

  /** Agent-initiated thread: same as create, but the first message is the agent's. */
  async commentOnFile(input: {
    agentId: string;
    path: string;
    anchor: DocThreadAnchor;
    body: string;
  }): Promise<DocThread> {
    return await this.toWire(await this.insert(input, "agent"));
  }

  private async insert(
    input: {
      agentId: string;
      path?: string;
      subject?: DocThreadSubject;
      answeredBy?: DocThreadAnswerer;
      anchor: DocThreadAnchor;
      body: string;
      topic?: { messageId: string; context: string };
    },
    author: DocThreadMessage["author"],
  ): Promise<DocThreadRecord> {
    const owned = await this.requireOwnedAgent(input.agentId);
    const now = this.now();
    const id = newDocThreadId();
    if (!input.path === !input.subject) {
      throw new DocThreadsError("invalid", "A thread needs either a path or a subject");
    }
    const threadPath = input.path ? await normalizeThreadPath(input.path, owned.cwd) : "";
    const text = threadPath ? await readTextFile(path.resolve(owned.cwd, threadPath)) : null;
    this.store.insertThread({
      id,
      agentId: input.agentId,
      workspaceId: owned.workspaceId,
      cwd: owned.cwd,
      path: threadPath,
      ...(input.subject ? { subject: input.subject } : {}),
      messagePlace: input.subject
        ? await this.findInChat(input.agentId, input.subject, input.anchor)
        : null,
      answeredBy: input.answeredBy ?? "agent",
      anchor: text === null ? input.anchor : withContext(input.anchor, text),
      status: "open",
      createdAt: now,
      updatedAt: now,
      firstMessage: { author, body: input.body, ts: now },
      topic: input.topic,
    });
    const created = this.requireThread(id);
    this.changed(created);
    return created;
  }

  /** A thread works without it, so a history that cannot be read does not stop one. */
  private async findInChat(
    agentId: string,
    subject: DocThreadSubject,
    anchor: DocThreadAnchor,
  ): Promise<MessagePlace | null> {
    if (subject.kind !== "message") return null;
    try {
      const message = await this.agents.getMessage(agentId, subject);
      return message && placeInMessage(message, { ...anchor, text: anchor.quote });
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Could not read the message a thread is on");
      return null;
    }
  }

  async replyToThread(
    input: ReplyDocThreadInput,
    author: "user" | "agent",
    expectedAgentId?: string,
  ): Promise<DocThread> {
    const record = this.requireThread(input.threadId);
    if (expectedAgentId && record.forkAgentId === expectedAgentId) {
      throw new DocThreadsError(
        "invalid",
        "You answer this thread yourself: write the answer as your message here, without this tool",
      );
    }
    if (expectedAgentId && record.agentId !== expectedAgentId) {
      throw new DocThreadsError("invalid", `Thread ${input.threadId} belongs to another agent`);
    }
    if (author === "agent") return await this.toWire(this.appendAgentReply(record, input.body));
    if (input.answeredBy === "fork" && record.answeredBy !== "fork") {
      return await this.handOverToFork(record, input);
    }
    const updated = this.append(record, { author, body: input.body, ts: this.now() });
    return await this.sendIfAsked(updated, input.send);
  }

  private appendAgentReply(record: DocThreadRecord, body: string): DocThreadRecord {
    this.delivery.replied(record.id);
    const message = { author: "agent" as const, body, ts: this.now() };
    return this.append(record, message, hasGoneToFork(record));
  }

  /** Waits for the fork: when there can be none, the thread stays the agent's and nothing is lost. */
  private async handOverToFork(
    { agentId, id }: DocThreadRecord,
    input: ReplyDocThreadInput,
  ): Promise<DocThread> {
    await this.requireForks(agentId);
    const { status } = this.requireThread(id);
    const { previous } = this.delivery.handOver(id);
    const message = { author: "user" as const, body: input.body, ts: this.now(), kind: FORK_START };
    const error = await this.delivery.askFork(this.append(this.requireThread(id), message), {
      picked: input.providerSwitch,
    });
    const thread = this.requireThread(id);
    // A second message is in it already: it shows the failure, and can be sent again.
    if (!error || thread.messages.at(-1)?.kind !== FORK_START) return await this.toWire(thread);
    await this.forks.remove(id);
    this.store.undoForkStart(id, status);
    this.delivery.takeBack(id, previous);
    this.changed(thread);
    throw error;
  }

  private append(
    record: DocThreadRecord,
    message: DocThreadMessage,
    isLate = false,
    topic?: { messageId: string; context: string },
  ): DocThreadRecord {
    this.store.appendMessage({
      threadId: record.id,
      message,
      updatedAt: message.ts,
      isLate,
      topic,
    });
    const updated = this.requireThread(record.id);
    this.changed(updated);
    return updated;
  }

  /** The comment is saved either way; a failed hand-over shows in the thread's delivery. */
  private async sendIfAsked(
    record: DocThreadRecord,
    send: boolean | undefined,
  ): Promise<DocThread> {
    if (send && record.answeredBy === "fork") {
      void this.delivery.askFork(record);
    } else if (send) {
      await this.delivery.send(record.agentId, [record]).catch((error: unknown) => {
        this.logger.warn({ err: error, threadId: record.id }, "Doc thread was not delivered");
      });
    }
    return await this.toWire(this.requireThread(record.id));
  }

  async resolveThread(input: ResolveDocThreadInput): Promise<DocThread> {
    const record = this.requireThread(input.threadId);
    if (input.onlyIfFinished && !this.isFinished(record)) return await this.toWire(record);
    this.store.setStatus(record.id, input.resolved ? "resolved" : "open", this.now());
    if (input.resolved) {
      this.store.markSeen(record.id);
      if (record.answeredBy === "fork") this.removeFork(record.id);
    }
    const updated = this.requireThread(input.threadId);
    this.changed(updated);
    return await this.toWire(updated);
  }

  private isFinished(thread: DocThreadRecord): boolean {
    return docThreadState({ ...thread, ...this.factsOf(thread) }) === "read";
  }

  /** What is known of a thread only while the daemon runs, next to what is stored. */
  private factsOf(thread: DocThreadRecord) {
    const { answeredBy, id } = thread;
    const answering = this.delivery.answerOf(id);
    return {
      unread:
        thread.hasUnreadMessage ||
        this.forks.needsPermission(id) ||
        this.delivery.hasUnseenFailure(id),
      ...(answering === undefined ? {} : { answering }),
      delivery: this.delivery.stateOf(id),
      busy: answeredBy === "fork" && (this.forks.isBusy(id) || this.delivery.isLeftToAgent(id)),
    };
  }

  /** The agent was archived or deleted. Its threads stay; a later question brings the fork back. */
  removeForks(agentId: string): void {
    for (const thread of this.store.listThreadRecords({ agentId })) {
      if (thread.answeredBy === "fork") this.removeFork(thread.id);
    }
  }

  private removeFork(threadId: string): void {
    void this.forks.remove(threadId).catch((error: unknown) => {
      this.logger.warn({ err: error, threadId }, "Thread fork was not removed");
    });
  }

  markRead(threadId: string): void {
    const record = this.requireThread(threadId);
    const hadFailure = this.delivery.markFailureSeen(threadId);
    if (this.store.markSeen(threadId) || hadFailure) this.changed(record);
  }

  /** What the user and the fork decided, for the user to check before it goes. */
  async summarize(threadId: string): Promise<string> {
    const thread = this.requireForkThread(threadId);
    return await this.forks.ask({
      thread,
      introduction: introduceFork(thread),
      question: summaryRequest(thread),
    });
  }

  async sendSummary(input: SendThreadSummaryInput): Promise<DocThread> {
    const thread = this.requireForkThread(input.threadId);
    await this.runner.send({
      agentId: thread.agentId,
      prompt: formatThreadSummary(input.summary, thread),
      source: { kind: "thread-summary", threadId: thread.id, label: questionLabel(thread) },
    });
    const message = { author: "user" as const, body: input.summary, ts: this.now() };
    return await this.toWire(this.append(thread, { ...message, kind: "summary" }));
  }

  private requireForkThread(threadId: string): DocThreadRecord {
    const thread = this.requireThread(threadId);
    if (thread.answeredBy !== "fork") {
      throw new DocThreadsError("invalid", "The agent already has everything in this thread");
    }
    return thread;
  }

  /**
   * Hands open threads of one agent to it as one prompt, in request order.
   * False when it is already on all of them, so a repeated request is harmless.
   */
  async sendThreads(input: SendAllDocThreadsInput): Promise<boolean> {
    await this.requireOwnedAgent(input.agentId);
    const threads = [...new Set(input.threadIds)].map((threadId) => {
      const record = this.requireThread(threadId);
      if (record.agentId !== input.agentId) {
        throw new DocThreadsError("invalid", `Thread ${threadId} belongs to another agent`);
      }
      if (record.status !== "open") {
        throw new DocThreadsError("invalid", `Thread ${threadId} is resolved`);
      }
      return record;
    });
    if (threads.length === 0) throw new DocThreadsError("invalid", "No threads to send");
    if (threads.every((thread) => this.delivery.stateOf(thread.id).state === "working")) {
      return false;
    }
    const forForks = threads.filter((thread) => thread.answeredBy === "fork");
    for (const thread of forForks) this.delivery.askFork(thread);
    const forAgent = threads.filter((thread) => thread.answeredBy === "agent");
    if (forAgent.length > 0) await this.delivery.send(input.agentId, forAgent);
    return true;
  }

  private async requireOwnedAgent(agentId: string): Promise<{ workspaceId: string; cwd: string }> {
    const owned = await this.agents.getAgentWorkspace(agentId);
    if (!owned) {
      throw new DocThreadsError("not_found", `Agent not found on this host: ${agentId}`);
    }
    return owned;
  }

  private requireThread(threadId: string): DocThreadRecord {
    const stored = this.store.getThreadRecord(threadId);
    if (!stored) {
      throw new DocThreadsError("not_found", `Thread not found: ${threadId}`);
    }
    return stored;
  }

  private async toWire(
    record: DocThreadRecord,
    filePath = filePathOf(record),
    placement?: DocThreadPlacement,
  ): Promise<DocThread> {
    const {
      workspaceId: _workspaceId,
      cwd: _cwd,
      messagePlace: _messagePlace,
      hasUnreadMessage: _hasUnreadMessage,
      lateAnswers: _lateAnswers,
      topicContext: _topicContext,
      ...wire
    } = record;
    const agentTitle = await this.agents.getAgentTitle(record.agentId);
    const shared = {
      ...wire,
      ...this.factsOf(record),
      finished: this.isFinished(record),
    };
    if (record.subject) return { ...shared, ...(agentTitle ? { agentTitle } : {}) };
    return {
      ...shared,
      filePath,
      ...(agentTitle ? { agentTitle } : {}),
      placement: placement ?? placeRecord(record, await readTextFile(filePath)),
    };
  }
}

/** A thread, and its file as the asking client names it. */
interface LocatedThread {
  record: DocThreadRecord;
  filePath: string;
}

function filePathOf(thread: { cwd: string; path: string }): string {
  return path.resolve(thread.cwd, thread.path);
}

/** Null when there is no such text file: the thread then keeps its last known lines. */
async function readTextFile(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function placeRecord(record: DocThreadRecord, text: string | null): DocThreadPlacement {
  if (text !== null) return placeAnchor(record.anchor, text);
  return {
    startLine: record.anchor.startLine,
    endLine: record.anchor.endLine,
    outdated: true,
  };
}

function isInside(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Without symlinks. A path that no longer exists keeps the name it has in its directory. */
async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target
      ? target
      : path.join(await canonicalPath(parent), path.basename(target));
  }
}

/** Relative to the agent's directory with `/`; absolute for a file outside it. */
async function normalizeThreadPath(raw: string, cwd: string): Promise<string> {
  const absolute = path.resolve(cwd, expandTilde(raw.trim()));
  const root = await canonicalPath(cwd);
  const canonical = await canonicalPath(absolute);
  if (!raw.trim() || canonical === root) {
    throw new DocThreadsError("invalid", `Invalid thread path: ${raw}`);
  }
  return isInside(root, canonical)
    ? path.relative(root, canonical).split(path.sep).join("/")
    : absolute;
}
