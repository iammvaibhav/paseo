import { stat } from "node:fs/promises";

import { FORKED_AT_LABEL, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { canForkForThread } from "@getpaseo/protocol/doc-threads/forks";
import type { Logger } from "pino";

import { buildAgentForkContextAttachment, selectForkContextRows } from "./activity-curator.js";
import type { AgentMessageDelivery } from "./agent-messages/index.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import { sendPromptToAgent } from "./agent-prompt.js";
import type {
  AgentMetadata,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import { resolveCreateAgentTitles } from "./create-agent-title.js";
import { buildAgentPrompt } from "./prompt-attachments.js";
import { resolveOmpForkCut } from "./providers/omp/fork-cut.js";
import {
  cloneOmpSessionFile,
  locateOmpSessionFile,
  readActiveOmpEntryChain,
} from "./providers/omp/session-descriptor.js";
import type { AgentAttachment, QueuedProviderSwitch } from "../messages.js";

const OPEN_CALL_RESULT = "[Still running when this copy was made. Its result is not known here.]";

export interface ForkAgentBoundary {
  /** Daemon timeline position of the boundary assistant message. */
  cursor?: { epoch: string; seq: number };
  /** Provider id of the boundary assistant message. */
  messageId?: string;
}

export interface ForkAgentInput {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** The fork's first turn is a direct prompt, so it joins anything already queued for it. */
  agentMessages: Pick<AgentMessageDelivery, "sendDirect">;
  sourceAgentId: string;
  /** First-turn prompt for the fork. */
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  /** Client-provided id for first-turn dedup. */
  messageId?: string;
  /** Assistant turn the fork's history ends at. Omit to fork everything up to now. */
  boundary?: ForkAgentBoundary;
  /** Config the fork should run with, when the caller changed it from the source. */
  overrides?: Partial<AgentSessionConfig>;
  labels?: Record<string, string>;
  logger: Logger;
}

export interface ForkAgentResult {
  agentId: string;
  /**
   * How the fork's history was carried: "native" cloned the provider's own
   * session file and resumed the fork from the copy; "snapshot" rendered the
   * daemon timeline into a chat-history attachment on the first prompt.
   */
  strategy: "native" | "snapshot";
}

/**
 * Fork a source agent (typically running) into a brand-new sibling/root agent
 * seeded with its history up to `boundary` (default: "up to now"), then run the
 * caller's `text` as the fork's first turn. The source agent is never touched.
 *
 * Two strategies:
 * - native: the source is OMP with a durable session file. The file is copied
 *   (or sliced to the requested boundary) to a fresh path and the fork resumes
 *   from the copy, so it keeps the provider's own history and cache. What a
 *   running source shows and has not written to its file yet, such as the
 *   answer it is streaming, goes along as text on the first prompt.
 * - snapshot: every other case (non-OMP source, provider switch, or no
 *   session file). A fresh session whose first prompt carries a chat-history
 *   text attachment rendered from the source timeline, sliced at exactly the
 *   requested point in the daemon timeline.
 */
export async function forkAgentToSibling(input: ForkAgentInput): Promise<ForkAgentResult> {
  const source = await resolveSourceAgent(input);
  // A provisional title derived from the fork's first prompt keeps the new tab
  // from being an exact duplicate of the source title. The caller can pin an
  // explicit title via `overrides.title`; when both are absent the prompt's
  // first line wins.
  const { provisionalTitle } = resolveCreateAgentTitles({
    configTitle: input.overrides?.title ?? null,
    initialPrompt: input.text,
  });

  // Native provider session clone + resume when the provider has a durable
  // session file (OMP): the fork resumes from a copy of the source's session
  // file, so it keeps the provider's own history and cache instead of a
  // rendered transcript. Falls back to the snapshot path below.
  const native = await tryNativeSessionFork({ input, source, provisionalTitle });
  if (native) {
    await runForkFirstTurn({
      input,
      agentId: native.agentId,
      attachments: native.attachments,
    });
    return { agentId: native.agentId, strategy: "native" };
  }

  const snapshot = await createSnapshotFork({ input, source, provisionalTitle });
  await runForkFirstTurn({
    input,
    agentId: snapshot.agentId,
    attachments: snapshot.attachments,
  });
  return { agentId: snapshot.agentId, strategy: "snapshot" };
}

/**
 * Resolve the source agent, falling back to its stored record when it is not
 * live. The projection carries the fields both fork strategies need, notably
 * the persisted provider handle (native session file) for the native path.
 */
async function resolveSourceAgent(
  input: Pick<ForkAgentInput, "agentManager" | "agentStorage" | "sourceAgentId">,
): Promise<ManagedAgent> {
  const live = input.agentManager.getAgent(input.sourceAgentId);
  if (live) {
    return live;
  }
  const record = await input.agentStorage.get(input.sourceAgentId);
  if (!record) {
    throw new Error(`Agent ${input.sourceAgentId} not found`);
  }
  return projectStoredAgentForFork(record);
}
/** Minimal ManagedAgent projection from a stored record for fork strategies. */
function projectStoredAgentForFork(record: StoredAgentRecord): ManagedAgent {
  // Optional fields are copied as-is; fork paths only read the subset they need.
  // eslint-disable-next-line complexity -- structural projection of optional config fields
  const config = {
    provider: record.provider,
    cwd: record.cwd,
    title: record.title ?? null,
    ...record.config,
  };
  return {
    id: record.id,
    cwd: record.cwd,
    workspaceId: record.workspaceId,
    provider: record.provider,
    config,
    // A reconstructed agent resumes from its stored provider handle (native
    // session file) when one exists; without it the fork falls back to the
    // snapshot path.
    persistence: record.persistence ?? null,
    currentModeId: record.lastModeId ?? record.config?.modeId ?? null,
    labels: record.labels ?? {},
  } as unknown as ManagedAgent;
}

/**
 * Fork via the provider's own session: copy the source's OMP session JSONL to
 * a fresh file and resume a brand-new agent from the copy. Returns null when
 * the source cannot be cloned natively (not OMP, no session-file handle, the
 * file is missing or holds nothing of the chat), so the caller falls back to
 * the snapshot path.
 */
async function tryNativeSessionFork(params: {
  input: ForkAgentInput;
  source: ManagedAgent;
  provisionalTitle: string | null;
}): Promise<{ agentId: string; attachments: AgentAttachment[] } | null> {
  const { input, source, provisionalTitle } = params;

  // Native clone+resume is only implemented for OMP session files today, and
  // only when the fork stays on OMP — a provider switch cannot reuse the file.
  const forkProvider = input.overrides?.provider ?? source.config.provider;
  const handle = source.persistence;
  if (forkProvider !== "omp" || !handle) {
    return null;
  }
  const resolvedFile = await findOmpSessionFile(source);
  if (!resolvedFile) {
    return null;
  }

  const timeline = await input.agentManager.describeTimeline(input.sourceAgentId);
  const rows = [];
  for await (const row of input.agentManager.walkTimelineBack(input.sourceAgentId, { expected: timeline })) rows.push(row);
  const { projectedRows, boundaryIndex } = selectForkContextRows({
    rows: rows.toReversed(),
    cursorBoundary: input.boundary?.cursor
      ? { timelineEpoch: timeline.epoch, cursor: input.boundary.cursor, head: timeline }
      : null,
    boundaryMessageId: input.boundary?.messageId,
  });
  // Read after the timeline: a running source writes on, and what it wrote since is not missing.
  const cut = resolveOmpForkCut({
    chain: await readActiveOmpEntryChain(resolvedFile),
    rows: projectedRows,
    boundaryIndex,
  });
  if (!cut) {
    return null;
  }
  const clone = await cloneOmpSessionFile(resolvedFile, {
    openCallResult: OPEN_CALL_RESULT,
    ...(cut.throughEntryId ? { throughEntryId: cut.throughEntryId } : {}),
  });
  const attachments = [...(input.attachments ?? [])];
  if (cut.unwritten.length > 0) {
    const unwritten = await buildAgentForkContextAttachment({
      async *walkBack() {
        for (let i = cut.unwritten.length - 1; i >= 0; i--) {
          const row = cut.unwritten[i]!;
          yield { ...row, seq: row.seqEnd };
        }
      },
      intro:
        "The end of the conversation above. It was still being written when this copy was made, so it is not among the messages above.",
    });
    attachments.push(unwritten.attachment);
  }
  const forkConfig = buildNativeForkConfig({ input, source, provisionalTitle });
  const metadata = buildForkPersistenceMetadata(forkConfig, source.cwd);

  const resumed = await input.agentManager.resumeAgentFromPersistence(
    {
      provider: "omp",
      sessionId: clone.sessionId,
      nativeHandle: clone.sessionFile,
      metadata,
    },
    forkConfig,
    undefined,
    {
      workspaceId: source.workspaceId,
      labels: { ...input.labels, [FORKED_AT_LABEL]: new Date().toISOString() },
      initialTitle: provisionalTitle,
    },
  );
  return { agentId: resumed.id, attachments };
}

export interface ThreadForkInput {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  sourceAgentId: string;
  title: string;
  /** COMPAT(readOnlyForks): the session of a fork made before forks were agents. */
  session: AgentPersistenceHandle | null;
  /** The provider and its settings that the user has picked for the source and not used yet. */
  picked?: QueuedProviderSwitch;
}

export interface ThreadFork {
  agentId: string;
  /** The history of a fork that could not take over the provider's session. */
  attachments: AgentAttachment[];
}

/**
 * A copy of an agent that answers one thread, with the same tools, mode, model and MCP servers. It
 * is an ordinary agent; `background` keeps it out of tabs, lists and notifications, and the parent
 * label archives it with its source. The source keeps running and is never touched.
 */
export async function openThreadFork(input: ThreadForkInput): Promise<ThreadFork> {
  const { agentManager, title } = input;
  const source = await resolveSourceAgent(input);
  if (!canForkForThread(source.provider)) {
    throw new Error(`${source.provider} agents cannot answer from a fork`);
  }
  const config = threadForkConfig(source, title, input.picked);
  const options = {
    workspaceId: source.workspaceId,
    background: true,
    labels: { [PARENT_AGENT_ID_LABEL]: source.id },
    initialTitle: title,
  };
  const staysOnProvider = config.provider === source.provider;
  const session = staysOnProvider ? (input.session ?? (await cloneThreadSession(source))) : null;
  if (session) {
    const agent = await agentManager.resumeAgentFromPersistence(
      { ...session, metadata: buildForkPersistenceMetadata(config, source.cwd) },
      config,
      undefined,
      options,
    );
    return { agentId: agent.id, attachments: [] };
  }
  const history = await buildAgentForkContextAttachment({
    walkBack: (walkOptions) => agentManager.walkTimelineBack(source.id, walkOptions),
    cursorBoundary: null,
    boundaryMessageId: null,
    agentTitle: source.config.title ?? null,
    cwd: source.cwd,
  });
  const agent = await agentManager.createAgent(config, undefined, options);
  return { agentId: agent.id, attachments: [history.attachment] };
}

/** Everything the source has at this moment. Another provider knows none of its settings. */
function threadForkConfig(
  source: ManagedAgent,
  title: string,
  picked: QueuedProviderSwitch | undefined,
): AgentSessionConfig {
  const own = { cwd: source.cwd, title, internal: false };
  if (!picked || picked.provider === source.provider) {
    const modeId = source.currentModeId ?? source.config.modeId;
    return { ...source.config, ...own, provider: source.provider, ...(modeId ? { modeId } : {}) };
  }
  const { systemPrompt, mcpServers } = source.config;
  return {
    ...own,
    provider: picked.provider,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(picked.model ? { model: picked.model } : {}),
    ...(picked.modeId ? { modeId: picked.modeId } : {}),
    ...(picked.thinkingOptionId ? { thinkingOptionId: picked.thinkingOptionId } : {}),
    ...(picked.providerOptions ? { providerOptions: picked.providerOptions } : {}),
  };
}

async function cloneThreadSession(source: ManagedAgent): Promise<AgentPersistenceHandle | null> {
  const file = await findOmpSessionFile(source);
  if (!file || !source.persistence) return null;
  const clone = await cloneOmpSessionFile(file, { openCallResult: OPEN_CALL_RESULT });
  return {
    ...source.persistence,
    sessionId: clone.sessionId,
    nativeHandle: clone.sessionFile,
  };
}

/** Null when the agent has no session file on disk to copy. */
async function findOmpSessionFile(source: ManagedAgent): Promise<string | null> {
  const handle = source.persistence?.nativeHandle;
  if (source.provider !== "omp" || typeof handle !== "string" || !handle.trim()) return null;
  // locateOmpSessionFile finds the real file when the handle is a stub or
  // stale path; a file that still cannot be resolved has no durable session.
  const file = await locateOmpSessionFile(handle);
  const info = await stat(file).catch(() => null);
  return info?.isFile() && info.size > 0 ? file : null;
}

function buildForkPersistenceMetadata(
  forkConfig: Partial<AgentSessionConfig>,
  defaultCwd: string,
): AgentMetadata {
  return {
    cwd: forkConfig.cwd ?? defaultCwd,
    ...(forkConfig.model ? { model: forkConfig.model } : {}),
    ...(forkConfig.thinkingOptionId ? { thinkingOptionId: forkConfig.thinkingOptionId } : {}),
    ...(forkConfig.modeId ? { modeId: forkConfig.modeId } : {}),
    ...(forkConfig.systemPrompt ? { systemPrompt: forkConfig.systemPrompt } : {}),
    ...(forkConfig.systemPromptMode ? { systemPromptMode: forkConfig.systemPromptMode } : {}),
    ...(forkConfig.toolAllowlist?.length ? { toolAllowlist: forkConfig.toolAllowlist } : {}),
  };
}

/**
 * Same-provider (OMP) fork config: carry the source's launch config — system
 * prompt, tool policy, model/mode/thinking — and apply the caller's overrides.
 * Mirrors the snapshot path's same-provider inheritance.
 */
function buildNativeForkConfig(params: {
  input: Pick<ForkAgentInput, "overrides">;
  source: ManagedAgent;
  provisionalTitle: string | null;
}): Partial<AgentSessionConfig> {
  const { input, source, provisionalTitle } = params;
  const modeId = source.currentModeId ?? source.config.modeId;
  return {
    ...(source.config.systemPrompt ? { systemPrompt: source.config.systemPrompt } : {}),
    ...(source.config.systemPromptMode ? { systemPromptMode: source.config.systemPromptMode } : {}),
    ...(source.config.toolAllowlist?.length ? { toolAllowlist: source.config.toolAllowlist } : {}),
    ...(source.config.mcpServers ? { mcpServers: source.config.mcpServers } : {}),
    ...(source.config.model ? { model: source.config.model } : {}),
    ...(source.config.thinkingOptionId ? { thinkingOptionId: source.config.thinkingOptionId } : {}),
    ...(modeId ? { modeId } : {}),
    ...(source.config.providerOptions ? { providerOptions: source.config.providerOptions } : {}),
    ...(source.config.toolPolicy ? { toolPolicy: source.config.toolPolicy } : {}),
    ...input.overrides,
    provider: "omp",
    // A fork stays in the source's workspace directory.
    cwd: source.config.cwd,
    title: provisionalTitle,
    // A fork is a fresh, user-visible sibling regardless of whether the source
    // was an internal/system agent.
    internal: false,
  };
}

async function createSnapshotFork(params: {
  input: ForkAgentInput;
  source: ManagedAgent;
  provisionalTitle: string | null;
}): Promise<{ agentId: string; attachments: AgentAttachment[] }> {
  const { input, source, provisionalTitle } = params;
  const timeline = await input.agentManager.describeTimeline(input.sourceAgentId);
  const forkContext = await buildAgentForkContextAttachment({
    walkBack: (options) => input.agentManager.walkTimelineBack(input.sourceAgentId, options),
    // No boundary => everything up to now.
    cursorBoundary: input.boundary?.cursor
      ? { timelineEpoch: timeline.epoch, cursor: input.boundary.cursor, head: timeline }
      : null,
    boundaryMessageId: input.boundary?.messageId ?? null,
    agentTitle: source.config.title ?? null,
    cwd: source.cwd,
  });

  // A fork that lands on a different provider than the source keeps only the
  // provider-agnostic config. providerOptions/toolPolicy and the
  // model/mode/thinking trio are provider-specific and are nonsense on the
  // new provider; the fork composer's overrides supply correct ones. Forking
  // across providers is only possible at all because the history travels as a
  // transcript rather than a resumed provider session.
  const switchedProvider =
    input.overrides?.provider != null && input.overrides.provider !== source.config.provider;
  const inherited: Partial<AgentSessionConfig> = switchedProvider
    ? {
        ...(source.config.systemPrompt ? { systemPrompt: source.config.systemPrompt } : {}),
        ...(source.config.mcpServers ? { mcpServers: source.config.mcpServers } : {}),
      }
    : source.config;
  const config: AgentSessionConfig = {
    ...inherited,
    ...input.overrides,
    provider: input.overrides?.provider ?? source.config.provider,
    // A fork stays in the source's workspace directory.
    cwd: source.config.cwd,
    title: provisionalTitle,
    // A fork is a fresh, user-visible sibling regardless of whether the source
    // was an internal/system agent.
    internal: false,
  };
  const created = await input.agentManager.createAgent(config, undefined, {
    workspaceId: source.workspaceId,
    initialTitle: provisionalTitle,
    ...(input.labels ? { labels: input.labels } : {}),
  });

  const attachments: AgentAttachment[] = [...(input.attachments ?? []), forkContext.attachment];
  return { agentId: created.id, attachments };
}

async function runForkFirstTurn(params: {
  input: ForkAgentInput;
  agentId: string;
  attachments?: AgentAttachment[];
}): Promise<void> {
  const { input } = params;
  const prompt: AgentPromptInput = buildAgentPrompt(input.text, input.images, params.attachments);
  await sendPromptToAgent({
    agentMessages: input.agentMessages,
    agentManager: input.agentManager,
    agentStorage: input.agentStorage,
    agentId: params.agentId,
    prompt,
    messageId: input.messageId,
    logger: input.logger,
  });
}
