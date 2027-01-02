import type { AgentLifecycleStatus } from "./agent-lifecycle.js";
import type { AgentBackgroundWorkSummary, WorkspaceStateBucket } from "./messages.js";

export type { WorkspaceStateBucket };
export type AgentAttentionReason = "finished" | "error" | "permission" | null | undefined;

// ============================================================================
// Canonical Mission Control lifecycle bucket (spec 01). One derivation for
// every consumer: roster, fleet_list_agents rows, agent snapshot payloads,
// and the world snapshot. Computed server-side from STORED state (agent
// record + review-state.json + proposal index), never from a truncated client
// event fold.
// ============================================================================

export type LifecycleBucket = "needs_you" | "running" | "ready" | "done" | "idle";

export interface LifecycleBucketInput {
  /** Outstanding permission requests on the live agent. */
  pendingPermissionCount: number;
  /** Pending proposals only; expired/failed are excluded. */
  pendingProposalCount: number;
  /**
   * Live attention reason. "finished" is READ-ONLY compat for records latched
   * before the finish latch was removed (finish now notifies directly and
   * never latches attention): it is accepted on read and never drives
   * needs_you.
   * COMPAT(finished-attention): latch removed in v0.3, remove after 2026-12-01.
   */
  attentionReason: "error" | "permission" | "finished" | null;
  /** Agent lifecycle status ("error" drives needs_you). */
  lastStatus: string | null;
  /** Lifecycle running/initializing. */
  running: boolean;
  reviewState: "none" | "ready" | "done" | "cleared";
  stopOrigin: "user" | "machinery" | "system" | null;
  /**
   * The last turn failed or was cut off by a daemon stop, and no turn has started since. Unlike
   * the "error" attention, opening the agent does not clear it.
   */
  lastTurnFailed?: boolean;
}

/**
 * Precedence (first match wins; a user stop excludes rule 1 so a stopped
 * agent never reads "needs you" — the user's stop is the terminal story
 * until they Clear it or a new run starts):
 * 1. needs_you — pendingPermissionCount>0 | attentionReason=="permission"
 *    | lastStatus=="error" | attentionReason=="error" | pendingProposalCount>0
 * 2. running — running
 * 3. done — stopOrigin=="user" && reviewState=="none"
 * 4. done — reviewState=="done"
 * 5. needs_you — lastTurnFailed (until the agent runs again, or is marked done)
 * 6. ready — reviewState=="ready"
 * 7. idle — includes reviewState=="cleared" (Clear removes the row)
 */
export function deriveLifecycleBucket(input: LifecycleBucketInput): LifecycleBucket {
  const userStopped = input.stopOrigin === "user";
  if (!userStopped) {
    if (input.pendingPermissionCount > 0 || input.attentionReason === "permission") {
      return "needs_you";
    }
    if (input.lastStatus === "error" || input.attentionReason === "error") {
      return "needs_you";
    }
    if (input.pendingProposalCount > 0) {
      return "needs_you";
    }
  }
  if (input.running) {
    return "running";
  }
  if (userStopped && input.reviewState === "none") {
    return "done";
  }
  if (input.reviewState === "done") {
    return "done";
  }
  if (input.lastTurnFailed && !userStopped && input.reviewState !== "cleared") {
    return "needs_you";
  }
  if (input.reviewState === "ready") {
    return "ready";
  }
  return "idle";
}

export interface AgentStateBucketInput {
  status: AgentLifecycleStatus;
  pendingPermissionCount?: number;
  requiresAttention?: boolean;
  attentionReason?: AgentAttentionReason;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  waitingOn?: number | null;
}

interface AgentActivityInput {
  status: AgentLifecycleStatus | null | undefined;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  waitingOn?: number | null;
}

/** A turn is running. Background work alone does not make this true. */
export function isAgentTurnRunning(input: Pick<AgentActivityInput, "status">): boolean {
  return input.status === "running";
}

/** The background work that counts toward waiting: running items, or all of them when not split. */
export function countedBackgroundWork(backgroundWork?: AgentBackgroundWorkSummary | null): number {
  return backgroundWork?.runningCount ?? backgroundWork?.count ?? 0;
}

/**
 * What the agent is waiting on. The daemon sends the number; a daemon that predates it sends only
 * background work, so that is the fallback.
 */
export function getAgentWaitingOn(
  input: Pick<AgentActivityInput, "backgroundWork" | "waitingOn">,
): number {
  return input.waitingOn ?? countedBackgroundWork(input.backgroundWork);
}

function isWaitingOnAnything(input: Pick<AgentActivityInput, "backgroundWork" | "waitingOn">) {
  return getAgentWaitingOn(input) > 0;
}

/** Running a turn, or waiting on something it started after the turn ended. */
export function isAgentBusy(input: AgentActivityInput): boolean {
  return isAgentTurnRunning(input) || isWaitingOnAnything(input);
}

/**
 * @deprecated COMPAT(isAgentRunning): added in v0.21.0, remove after 2027-06-06.
 * Published in 0.20.x, so outside importers still resolve it. It means a running turn or counted
 * background work; use `isAgentTurnRunning` or `isAgentBusy` instead.
 */
export function isAgentRunning(
  input: Pick<AgentActivityInput, "status" | "backgroundWork">,
): boolean {
  return isAgentTurnRunning(input) || countedBackgroundWork(input.backgroundWork) > 0;
}

const WORKSPACE_STATE_BUCKET_PRIORITY = {
  needs_input: 0,
  failed: 1,
  running: 2,
  waiting: 3,
  attention: 4,
  done: 5,
} as const satisfies Record<WorkspaceStateBucket, number>;

// An error is a notification like a finish: once the user has seen it, the agent stops showing as
// failed even though its lifecycle stays "error" until the next turn starts.
function hasUnreadError(input: AgentStateBucketInput): boolean {
  return input.requiresAttention === true && input.attentionReason === "error";
}

export function deriveAgentStateBucket(input: AgentStateBucketInput): WorkspaceStateBucket {
  if ((input.pendingPermissionCount ?? 0) > 0 || input.attentionReason === "permission") {
    return "needs_input";
  }
  if (hasUnreadError(input)) {
    return "failed";
  }
  if (isAgentTurnRunning(input)) {
    return "running";
  }
  if (isWaitingOnAnything(input)) {
    return "waiting";
  }
  if (input.requiresAttention) {
    return "attention";
  }
  return "done";
}

export function getWorkspaceStateBucketPriority(bucket: WorkspaceStateBucket): number {
  return WORKSPACE_STATE_BUCKET_PRIORITY[bucket];
}

export function getAgentStatusPriority(input: AgentStateBucketInput): number {
  if ((input.pendingPermissionCount ?? 0) > 0 || input.attentionReason === "permission") {
    return 0;
  }
  if (hasUnreadError(input)) {
    return 1;
  }
  // Lists keep every busy agent together; running versus waiting is a display distinction.
  if (isAgentBusy(input)) {
    return 2;
  }
  if (input.status === "initializing") {
    return 3;
  }
  return 4;
}

/**
 * Map the canonical Mission Control lifecycle bucket to the workspace visual
 * vocabulary (workspace rows / project badges). No lifecycle bucket maps to
 * workspace `failed` — `failed` stays on the wire enum for compat only, and no
 * agent contribution may produce it.
 */
const LIFECYCLE_TO_WORKSPACE_STATUS: Record<LifecycleBucket, WorkspaceStateBucket> = {
  needs_you: "needs_input",
  running: "running",
  ready: "attention",
  done: "done",
  idle: "done",
};

export function lifecycleBucketToWorkspaceStatus(bucket: LifecycleBucket): WorkspaceStateBucket {
  return LIFECYCLE_TO_WORKSPACE_STATUS[bucket];
}
