import type { Logger } from "pino";

import {
  AgentRunCancellationError,
  type AgentRunCancellationResult,
  type ManagedAgent,
} from "./agent-manager.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { DaemonCaller } from "../authorization/index.js";

export type LifecycleAgentSnapshot = Pick<ManagedAgent, "id" | "cwd" | "lifecycle" | "internal">;

export interface LifecycleAgentManager {
  getAgent(agentId: string): LifecycleAgentSnapshot | null;
  hasInFlightRun(agentId: string): boolean;
  cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult>;
  stopPendingResume(agentId: string): Promise<void>;
  archiveAgentForClient(
    agentId: string,
    options?: { actorAgentId?: string; caller?: DaemonCaller },
  ): Promise<{ archivedAt: string }>;
  closeAgent(agentId: string, options?: { caller?: DaemonCaller }): Promise<void>;
  setLabels(agentId: string, labels: Record<string, string>): Promise<void>;
  detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }>;
  notifyAgentState(agentId: string): void;
  updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
      provider?: string;
      model?: string | null;
      modeId?: string;
    },
  ): Promise<void>;
}

export interface LifecycleAgentStorage {
  get(agentId: string): Promise<StoredAgentRecord | null>;
  upsert(record: StoredAgentRecord): Promise<void>;
}

export interface AgentLifecycleCommandDependencies {
  agentManager: LifecycleAgentManager;
  agentStorage: LifecycleAgentStorage;
  logger: Logger;
}

/**
 * Reconcile a stored record that claims a busy state but has NO live runtime
 * (a "phantom": the provider never launched, or the daemon restarted over a
 * dead run). The record would otherwise stay "running" forever — an explicit
 * cancel must clear it, mirroring the mission-control watchdog's
 * selfHealDeadRuntime (record -> error, terminal). Returns false when there is
 * nothing to reconcile (archived, or already in a terminal state).
 */
async function reconcileDeadRunRecord(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentStorage" | "logger">,
  record: StoredAgentRecord,
): Promise<boolean> {
  if (record.archivedAt) {
    return false;
  }
  if (record.lastStatus !== "running" && record.lastStatus !== "initializing") {
    return false;
  }
  await dependencies.agentStorage.upsert({
    ...record,
    lastStatus: "error",
    // Keep any existing provider error text (a failed launch already carried
    // it); a dead runtime with none gets a diagnostic so the board explains
    // the state instead of a bare "running" zombie.
    lastError: record.lastError ?? "Provider runtime is no longer alive; run interrupted",
    updatedAt: new Date().toISOString(),
  });
  dependencies.logger.warn(
    { agentId: record.id, previousStatus: record.lastStatus },
    "cancelAgentRunCommand: reconciled phantom running record to error (no live runtime)",
  );
  return true;
}

export async function cancelAgentRunCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
): Promise<{ cancelled: boolean }> {
  const { agentManager, agentStorage, logger } = dependencies;
  await agentManager.stopPendingResume(agentId);
  const agent = agentManager.getAgent(agentId);
  if (!agent) {
    const record = await agentStorage.get(agentId);
    if (!record) {
      logger.trace({ agentId }, "cancelAgentRunCommand: agent not found");
      throw new Error(`Agent ${agentId} not found`);
    }
    // An explicit cancel of an agent whose record says busy but that has NO
    // live runtime reconciles the record to a terminal state instead of
    // leaving it "running" forever.
    return { cancelled: await reconcileDeadRunRecord(dependencies, record) };
  }

  const hasInFlightRun = agentManager.hasInFlightRun(agentId);
  if (!hasInFlightRun) {
    logger.trace(
      { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
      "cancelAgentRunCommand: skipping because agent is not running",
    );
    return { cancelled: false };
  }

  logger.debug(
    { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
    "cancelAgentRunCommand: interrupting",
  );
  const startedAt = Date.now();
  const cancellation = await agentManager.cancelAgentRun(agentId);
  logger.debug(
    { agentId, cancellation: cancellation.status, durationMs: Date.now() - startedAt },
    "cancelAgentRunCommand: cancelAgentRun completed",
  );

  if (cancellation.status === "refused") {
    logger.warn(
      { agentId },
      "cancelAgentRunCommand: reported running but no active run was cancelled",
    );
    throw new AgentRunCancellationError(agentId, "stop");
  }

  return { cancelled: cancellation.status === "settled" };
}

export interface ArchiveAgentResult {
  agentId: string;
  archivedAt: string;
  /** Null for an internal agent, which is closed and leaves no record behind. */
  record: StoredAgentRecord | null;
}

export async function archiveAgentCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
  options?: { actorAgentId?: string; caller?: DaemonCaller },
): Promise<ArchiveAgentResult> {
  const archiveOptions =
    options?.actorAgentId !== undefined || options?.caller !== undefined ? options : undefined;
  const { archivedAt } = archiveOptions
    ? await dependencies.agentManager.archiveAgentForClient(agentId, archiveOptions)
    : await dependencies.agentManager.archiveAgentForClient(agentId);
  const record = await dependencies.agentStorage.get(agentId);
  return { agentId, archivedAt, record };
}

export async function closeAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
  options?: { caller?: DaemonCaller },
): Promise<void> {
  await dependencies.agentManager.stopPendingResume(agentId);
  await dependencies.agentManager.closeAgent(
    agentId,
    options?.caller ? { caller: options.caller } : undefined,
  );
}

export interface UpdateAgentResult {
  accepted: boolean;
  error: string | null;
}

/** Identity + runtime metadata the update RPC may patch on an agent. */
interface UpdateAgentMetadataPatch {
  title?: string;
  shortDescription?: string;
  labels?: Record<string, string>;
  provider?: string;
  model?: string | null;
  modeId?: string;
}

export async function updateAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: {
    agentId: string;
    name?: string;
    title?: string;
    shortDescription?: string;
    labels?: Record<string, string>;
    provider?: string;
    model?: string | null;
    modeId?: string;
  },
): Promise<UpdateAgentResult> {
  // Legacy wire `name` is an alias for the display title (pre-v3). The
  // explicit `title` field wins when both are present.
  const title = input.title?.trim() ?? input.name?.trim();
  const shortDescription = input.shortDescription?.trim();
  const labels = input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined;
  const provider = input.provider?.trim();
  const model = input.model;
  const modeId = input.modeId?.trim();

  const updates: UpdateAgentMetadataPatch = {};
  if (title) {
    updates.title = title;
  }
  if (shortDescription) {
    updates.shortDescription = shortDescription;
  }
  if (labels) {
    updates.labels = labels;
  }
  if (provider) {
    updates.provider = provider;
  }
  if (model !== undefined) {
    updates.model = model;
  }
  if (modeId !== undefined) {
    updates.modeId = modeId;
  }

  if (Object.keys(updates).length === 0) {
    return {
      accepted: false,
      error:
        "Nothing to update (provide name, title, shortDescription, labels, provider, and/or model)",
    };
  }

  await dependencies.agentManager.updateAgentMetadata(input.agentId, updates);

  return {
    accepted: true,
    error: null,
  };
}

export interface DetachAgentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  previousParentAgentId: string | null;
}

export async function detachAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
): Promise<DetachAgentResult> {
  const result = await dependencies.agentManager.detachAgent(agentId);
  return {
    agentId,
    ...result,
  };
}
