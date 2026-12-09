import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import {
  deriveLifecycleBucket,
  getAgentWaitingOn,
  type AgentAttentionReason,
  type LifecycleBucket,
} from "@getpaseo/protocol/agent-state-bucket";

export type SidebarLifecycleBucket = LifecycleBucket;
export type SidebarAttentionReason = AgentAttentionReason;

/**
 * Sidebar visual vocabulary, shared with workspace-status rendering
 * (workspace rows and project badges key off the same strings).
 */
export type SidebarStateBucket =
  | "needs_input"
  | "failed"
  | "running"
  | "waiting"
  | "attention"
  | "done";

export interface SidebarAgentBucketInput {
  /** Canonical daemon-owned bucket (spec 01); absent on older daemons. */
  bucket?: LifecycleBucket | null;
  status: AgentLifecycleStatus;
  pendingPermissionCount?: number;
  attentionReason?: AgentAttentionReason;
  stoppedBy?: "user" | "machinery" | "system" | null;
  /** Stored review state when the caller can see it; otherwise derived. */
  reviewState?: "none" | "ready" | "done" | "cleared";
  /** Background work the agent still owns after its turn ended. */
  backgroundWork?: AgentBackgroundWorkSummary | null;
  /** What the agent waits on in total; older daemons send only background work. */
  waitingOn?: number | null;
}

/** Canonical bucket to the shared sidebar/workspace visual vocabulary. */
const LIFECYCLE_TO_SIDEBAR: Record<LifecycleBucket, SidebarStateBucket> = {
  needs_you: "needs_input",
  running: "running",
  ready: "attention",
  done: "done",
  idle: "done",
};

/**
 * The canonical lifecycle bucket: the daemon-owned field when present, else
 * the spec-01 derivation over the payload fields (older daemons omit the
 * field). reviewState and the proposal index are server-side state the client
 * payload cannot see: a finished run with no recorded user stop reads as
 * ready for review, and everything else without recorded state is idle. A
 * caller that DOES see the stored reviewState may pass it explicitly; it wins
 * over the attention-derived guess (so e.g. a user-stopped run whose
 * reviewState was cleared reads as done, not needs_you).
 */
export function deriveSidebarLifecycleBucket(input: SidebarAgentBucketInput): LifecycleBucket {
  if (input.bucket) {
    return input.bucket;
  }
  const userStopped = input.stoppedBy === "user";
  const reviewState =
    input.reviewState ?? (input.attentionReason === "finished" && !userStopped ? "ready" : "none");
  return deriveLifecycleBucket({
    pendingPermissionCount: input.pendingPermissionCount ?? 0,
    pendingProposalCount: 0,
    attentionReason: input.attentionReason ?? null,
    lastStatus: input.status,
    running: input.status === "running" || input.status === "initializing",
    reviewState,
    stopOrigin: input.stoppedBy ?? null,
  });
}

export function deriveSidebarStateBucket(input: SidebarAgentBucketInput): SidebarStateBucket {
  const bucket = LIFECYCLE_TO_SIDEBAR[deriveSidebarLifecycleBucket(input)];
  // Work the agent started (background work, awaited agents) keeps it waiting after its turn
  // ends, as in deriveAgentStateBucket; needs-input still outranks it.
  if (getAgentWaitingOn(input) > 0 && (bucket === "attention" || bucket === "done")) {
    return "waiting";
  }
  return bucket;
}

// Most urgent first, for collapsing a project's workspaces into one badge. This is
// deliberately NOT STATUS_BUCKET_ORDER below, which ranks "attention" above "running": on a
// collapsed project row we want an actively-working project to keep showing the loader,
// so "running" and "waiting" outrank "attention" here. needs_input and failed still win over
// them; done stays last.
const STATUS_BUCKET_PRIORITY: readonly SidebarStateBucket[] = [
  "needs_input",
  "failed",
  "running",
  "waiting",
  "attention",
  "done",
];

export function getSidebarStateBucketPriority(bucket: SidebarStateBucket): number {
  const rank = STATUS_BUCKET_PRIORITY.indexOf(bucket);
  return rank === -1 ? STATUS_BUCKET_PRIORITY.length - 1 : rank;
}

/**
 * The order states are listed in when all of them are shown side by side rather than collapsed
 * into one — the sidebar's status groups, and the subagent pill's segments. Anything the user has
 * to act on comes before anything that is still moving on its own, and a turn that is running
 * comes before one that is only waiting on background work.
 */
export const STATUS_BUCKET_ORDER: readonly SidebarStateBucket[] = [
  "needs_input",
  "failed",
  "attention",
  "running",
  "waiting",
  "done",
] as const;

/**
 * Collapses many workspace status buckets into the single most urgent one, so a
 * collapsed project row can stand in for the child rows it hides.
 */
export function aggregateSidebarStateBuckets(
  buckets: Iterable<SidebarStateBucket>,
): SidebarStateBucket {
  let bestRank = STATUS_BUCKET_PRIORITY.length - 1;
  for (const bucket of buckets) {
    const rank = STATUS_BUCKET_PRIORITY.indexOf(bucket);
    if (rank !== -1 && rank < bestRank) {
      bestRank = rank;
    }
  }
  return STATUS_BUCKET_PRIORITY[bestRank] ?? "done";
}
