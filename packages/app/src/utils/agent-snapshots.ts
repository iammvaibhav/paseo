import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { Agent, SessionState } from "@/stores/session-store";
import {
  TURN_LIVENESS_IDLE,
  type ActiveTurnIdentity,
  type TurnLiveness,
} from "@/timeline/turn-liveness";

function normalizeActiveTurn(
  snapshot: AgentSnapshotPayload,
  lastUserMessageAt: Date | null,
): ActiveTurnIdentity | null {
  if (snapshot.activeTurn === null) return null;
  if (snapshot.activeTurn) {
    return {
      turnId: snapshot.activeTurn.turnId,
      startedAt: snapshot.activeTurn.startedAt ? new Date(snapshot.activeTurn.startedAt) : null,
    };
  }
  return snapshot.status === "running" ? { turnId: null, startedAt: lastUserMessageAt } : null;
}

function normalizeTurn(
  snapshot: AgentSnapshotPayload,
  lastUserMessageAt: Date | null,
): TurnLiveness {
  const activeTurn = normalizeActiveTurn(snapshot, lastUserMessageAt);
  if (activeTurn) {
    return { phase: "open", ...activeTurn, cancellationRequestId: null };
  }
  if (snapshot.nextTurnPending) {
    return { phase: "pending_next", cancellationRequestId: null };
  }
  return TURN_LIVENESS_IDLE;
}

function projectActiveTurn(
  agent: Agent,
): Pick<AgentSnapshotPayload, "activeTurn" | "nextTurnPending"> {
  if (agent.turn.phase === "idle") return { activeTurn: null };
  if (agent.turn.phase === "pending_next") return { activeTurn: null, nextTurnPending: true };
  if (agent.turn.turnId === null) return {};
  return {
    activeTurn: {
      turnId: agent.turn.turnId,
      startedAt: agent.turn.startedAt?.toISOString() ?? null,
    },
  };
}

export function derivePendingPermissionKey(
  agentId: string,
  request: AgentPermissionRequest,
): string {
  const fallbackId =
    request.id ||
    (typeof request.metadata?.id === "string" ? request.metadata.id : undefined) ||
    request.name ||
    request.title ||
    `${request.kind}:${JSON.stringify(request.input ?? request.metadata ?? {})}`;

  return `${agentId}:${fallbackId}`;
}

function projectAttentionFields(
  agent: Agent,
): Pick<AgentSnapshotPayload, "requiresAttention" | "attentionReason" | "attentionTimestamp"> {
  return {
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp?.toISOString() ?? null,
  };
}

export function projectAgentSnapshot(agent: Agent): AgentSnapshotPayload {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    model: agent.model,
    ...(agent.options ? { options: agent.options } : {}),
    ...(agent.controls ? { controls: agent.controls } : {}),
    thinkingOptionId: agent.thinkingOptionId ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt?.toISOString() ?? null,
    status: agent.status,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    ...projectActiveTurn(agent),
    capabilities: agent.capabilities,
    currentModeId: agent.currentModeId,
    availableModes: agent.availableModes,
    pendingPermissions: agent.pendingPermissions,
    persistence: agent.persistence,
    ...(agent.runtimeInfo ? { runtimeInfo: agent.runtimeInfo } : {}),
    ...(agent.usageScopeKey ? { usageScopeKey: agent.usageScopeKey } : {}),
    ...(agent.lastUsage ? { lastUsage: agent.lastUsage } : {}),
    ...(agent.sessionMetrics ? { sessionMetrics: agent.sessionMetrics } : {}),
    ...(agent.lastError ? { lastError: agent.lastError } : {}),
    title: agent.title,
    labels: agent.labels,
    ...(agent.metadata ? { metadata: agent.metadata } : {}),
    ...projectAttentionFields(agent),
    ...(agent.bucket ? { bucket: agent.bucket } : {}),
    archivedAt: agent.archivedAt?.toISOString() ?? null,
    ...(agent.reminder !== undefined ? { reminder: agent.reminder } : {}),
    ...(agent.background ? { background: true } : {}),
  };
}

function parseOptionalDate(value: string | null | undefined): Date | null {
  return value ? new Date(value) : null;
}

export function normalizeAgentSnapshot(snapshot: AgentSnapshotPayload, serverId: string) {
  const createdAt = new Date(snapshot.createdAt);
  const updatedAt = new Date(snapshot.updatedAt);
  const lastUserMessageAt = parseOptionalDate(snapshot.lastUserMessageAt);
  const attentionTimestamp = parseOptionalDate(snapshot.attentionTimestamp);
  const archivedAt = parseOptionalDate(snapshot.archivedAt);
  const parent = getParentAddressFromLabels(snapshot.labels, serverId);
  const parentAgentId = parent?.serverId === serverId ? parent.agentId : null;
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  // Old daemons expose only status. Normalize that legacy signal once so the rest
  // of the app consumes one activity shape.
  const turn = normalizeTurn(snapshot, lastUserMessageAt);

  return {
    serverId,
    id: snapshot.id,
    provider: snapshot.provider,
    status: snapshot.status,
    backgroundWork: snapshot.backgroundWork,
    waitingOn: snapshot.waitingOn,
    turn,
    createdAt,
    updatedAt,
    lastUserMessageAt,
    lastActivityAt: updatedAt,
    capabilities: snapshot.capabilities,
    currentModeId: snapshot.currentModeId,
    availableModes: snapshot.availableModes ?? [],
    pendingPermissions: snapshot.pendingPermissions ?? [],
    persistence: snapshot.persistence ?? null,
    runtimeInfo: snapshot.runtimeInfo,
    usageScopeKey: snapshot.usageScopeKey,
    lastUsage: snapshot.lastUsage,
    sessionMetrics: snapshot.sessionMetrics,
    lastError: snapshot.lastError ?? null,
    title: snapshot.title ?? null,
    name: snapshot.name ?? null,
    shortDescription: snapshot.shortDescription ?? null,
    cwd: snapshot.cwd,
    workspaceId: snapshot.workspaceId,
    model: snapshot.model ?? null,
    options: snapshot.options,
    controls: snapshot.controls,
    thinkingOptionId: snapshot.thinkingOptionId ?? null,
    effectiveThinkingOptionId:
      snapshot.effectiveThinkingOptionId ??
      snapshot.runtimeInfo?.thinkingOptionId ??
      snapshot.thinkingOptionId ??
      null,
    requiresAttention: snapshot.requiresAttention ?? false,
    attentionReason: snapshot.attentionReason ?? null,
    attentionTimestamp,
    stoppedBy: snapshot.stoppedBy ?? null,
    bucket: snapshot.bucket,
    archivedAt,
    background: snapshot.background === true,
    parentAgentId,
    labels: snapshot.labels,
    providerUnavailable: snapshot.providerUnavailable === true,
    reminder: snapshot.reminder,
    metadata: snapshot.metadata,
  };
}

/**
 * Resolve an agent snapshot from a session, spanning both directories.
 *
 * Active, project-placed agents live in `agents`; agents hydrated without a
 * project placement (and archived ones) live in `agentDetails` — see
 * `AgentDirectoryReplica.acceptFetched`. Callers that render or gate on an agent must
 * consult both, otherwise a live agent looks statusless for the whole run.
 */
export function resolveSessionAgent(
  session: Pick<SessionState, "agents" | "agentDetails"> | undefined,
  agentId: string | undefined,
): Agent | null {
  if (!agentId) return null;
  return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
}
