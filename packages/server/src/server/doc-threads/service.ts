import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import type {
  DocThread,
  DocThreadAnchor,
  DocThreadMessage,
  DocThreadPlacement,
  DocThreadRecipient,
} from "@getpaseo/protocol/doc-threads/types";
import { expandTilde } from "../../utils/path.js";
import type { SessionInboundMessage } from "../messages.js";
import { DocThreadsDelivery, type DocThreadsAgentRunner } from "./delivery.js";
import { placeAnchor, withContext } from "./placement.js";
import { newDocThreadId, type DocThreadRecord, type DocThreadStore } from "./store.js";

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

export interface DocThreadsAgentLookup {
  /** Null when this host does not own the agent. */
  getAgentWorkspace(agentId: string): Promise<{ workspaceId: string; cwd: string } | null>;
  getAgentTitle(agentId: string): Promise<string | null>;
  /** Agents on this host a person can talk to, the most recently used first. */
  listAgents(): Promise<Array<DocThreadRecipient & { cwd: string }>>;
}

export interface DocThreadsServiceOptions {
  store: DocThreadStore;
  agents: DocThreadsAgentLookup;
  runner: DocThreadsAgentRunner;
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
  private readonly delivery: DocThreadsDelivery;
  private readonly now: () => string;
  private readonly logger: Logger;
  private readonly changeListeners = new Set<(event: DocThreadChangedEvent) => void>();

  constructor(options: DocThreadsServiceOptions) {
    this.store = options.store;
    this.agents = options.agents;
    this.now = options.now ?? (() => new Date().toISOString());
    this.logger = options.logger.child({ module: "doc-threads" });
    this.delivery = new DocThreadsDelivery(
      options.runner,
      {
        answered: (threadId) =>
          this.store.getThreadRecord(threadId)?.messages.at(-1)?.author !== "user",
        postAgentReply: (threadId, body) => {
          this.append(this.requireThread(threadId), { author: "agent", body, ts: this.now() });
        },
        changed: (threads) => {
          for (const thread of threads) this.changed(thread);
        },
      },
      this.logger,
    );
  }

  onChange(listener: (event: DocThreadChangedEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private changed(thread: DocThreadRecord): void {
    const event = { agentId: thread.agentId, path: thread.path, threadIds: [thread.id] };
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn({ err: error }, "Doc threads change listener failed");
      }
    }
  }

  async listThreads(input: ListDocThreadsInput): Promise<DocThread[]> {
    const located = input.agentId
      ? await this.listAgentThreads(input.agentId, input.path)
      : await this.listDirectoryThreads(input.cwd, input.path);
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
        this.toWire(record, filePath, placeRecord(record, await readText(filePath))),
      ),
    );
  }

  private async listAgentThreads(
    agentId: string,
    threadPath: string | undefined,
  ): Promise<LocatedThread[]> {
    const owned = await this.requireOwnedAgent(agentId);
    const records = this.store.listThreadRecords({
      agentId,
      workspaceId: owned.workspaceId,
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
    const created = await this.insert(input, "user");
    return await this.sendIfAsked(created, input.send);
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
    input: { agentId: string; path: string; anchor: DocThreadAnchor; body: string },
    author: DocThreadMessage["author"],
  ): Promise<DocThreadRecord> {
    const owned = await this.requireOwnedAgent(input.agentId);
    const now = this.now();
    const id = newDocThreadId();
    const threadPath = await normalizeThreadPath(input.path, owned.cwd);
    const text = await readTextFile(path.resolve(owned.cwd, threadPath));
    this.store.insertThread({
      id,
      agentId: input.agentId,
      workspaceId: owned.workspaceId,
      cwd: owned.cwd,
      path: threadPath,
      anchor: text === null ? input.anchor : withContext(input.anchor, text),
      status: "open",
      createdAt: now,
      updatedAt: now,
      firstMessage: { author, body: input.body, ts: now },
    });
    const created = this.requireThread(id);
    this.changed(created);
    return created;
  }

  async replyToThread(
    input: ReplyDocThreadInput,
    author: "user" | "agent",
    expectedAgentId?: string,
  ): Promise<DocThread> {
    const record = this.requireThread(input.threadId);
    if (expectedAgentId && record.agentId !== expectedAgentId) {
      throw new DocThreadsError("invalid", `Thread ${input.threadId} belongs to another agent`);
    }
    const updated = this.append(record, { author, body: input.body, ts: this.now() });
    return await this.sendIfAsked(updated, author === "user" && input.send);
  }

  private append(record: DocThreadRecord, message: DocThreadMessage): DocThreadRecord {
    this.store.appendMessage({ threadId: record.id, message, updatedAt: message.ts });
    const updated = this.requireThread(record.id);
    this.changed(updated);
    return updated;
  }

  /** The comment is saved either way; a failed hand-over shows in the thread's delivery. */
  private async sendIfAsked(
    record: DocThreadRecord,
    send: boolean | undefined,
  ): Promise<DocThread> {
    if (send) {
      await this.delivery.send(record.agentId, [record]).catch((error: unknown) => {
        this.logger.warn({ err: error, threadId: record.id }, "Doc thread was not delivered");
      });
    }
    return await this.toWire(this.requireThread(record.id));
  }

  async resolveThread(input: ResolveDocThreadInput): Promise<DocThread> {
    const record = this.requireThread(input.threadId);
    this.store.setStatus(record.id, input.resolved ? "resolved" : "open", this.now());
    const updated = this.requireThread(input.threadId);
    this.changed(updated);
    return await this.toWire(updated);
  }

  /**
   * Hands open threads of one agent to it as one prompt, in request order.
   * False when it is already on all of them, so a repeated request is harmless.
   */
  async sendThreads(input: SendAllDocThreadsInput): Promise<boolean> {
    const owned = await this.requireOwnedAgent(input.agentId);
    const threads = [...new Set(input.threadIds)].map((threadId) => {
      const record = this.requireThread(threadId);
      if (record.agentId !== input.agentId) {
        throw new DocThreadsError("invalid", `Thread ${threadId} belongs to another agent`);
      }
      if (record.workspaceId !== owned.workspaceId) {
        throw new DocThreadsError("invalid", `Thread ${threadId} is in another workspace`);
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
    await this.delivery.send(input.agentId, threads);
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
    const { workspaceId: _workspaceId, cwd: _cwd, ...wire } = record;
    const agentTitle = await this.agents.getAgentTitle(record.agentId);
    return {
      ...wire,
      filePath,
      ...(agentTitle ? { agentTitle } : {}),
      placement: placement ?? placeRecord(record, await readTextFile(filePath)),
      delivery: this.delivery.stateOf(record.id),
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
