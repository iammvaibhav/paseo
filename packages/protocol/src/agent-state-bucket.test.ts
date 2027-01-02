import { describe, expect, it } from "vitest";
import {
  deriveAgentStateBucket,
  deriveLifecycleBucket,
  getAgentStatusPriority,
  getWorkspaceStateBucketPriority,
  isAgentBusy,
  isAgentRunning,
  isAgentTurnRunning,
  type LifecycleBucketInput,
} from "./agent-state-bucket.js";

describe("deriveAgentStateBucket", () => {
  it("shows idle agents with background work as waiting while preserving attention precedence", () => {
    const backgroundWork = { count: 1 };
    expect(
      deriveAgentStateBucket({
        status: "idle",
        backgroundWork,
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("waiting");
    expect(
      deriveAgentStateBucket({ status: "idle", backgroundWork, attentionReason: "permission" }),
    ).toBe("needs_input");
    expect(deriveAgentStateBucket({ status: "error", backgroundWork })).toBe("waiting");
    expect(
      deriveAgentStateBucket({
        status: "error",
        backgroundWork,
        requiresAttention: true,
        attentionReason: "error",
      }),
    ).toBe("failed");
    expect(deriveAgentStateBucket({ status: "idle", backgroundWork: { count: 0 } })).toBe("done");
  });
  it("keeps passive background work visible without changing agent status or priority", () => {
    const passive = { status: "idle", backgroundWork: { count: 1, runningCount: 0 } } as const;
    expect(deriveAgentStateBucket(passive)).toBe("done");
    expect(deriveAgentStateBucket({ ...passive, requiresAttention: true })).toBe("attention");
    expect(deriveAgentStateBucket({ ...passive, status: "running" })).toBe("running");
    expect(getAgentStatusPriority(passive)).toBe(getAgentStatusPriority({ status: "idle" }));
    expect(
      deriveAgentStateBucket({ ...passive, backgroundWork: { count: 2, runningCount: 1 } }),
    ).toBe("waiting");
  });

  it("waits on the number the daemon sent, which also counts agents the agent awaits", () => {
    expect(deriveAgentStateBucket({ status: "idle", waitingOn: 3 })).toBe("waiting");
    expect(deriveAgentStateBucket({ status: "idle", waitingOn: 0 })).toBe("done");
    expect(deriveAgentStateBucket({ status: "idle", waitingOn: 0, requiresAttention: true })).toBe(
      "attention",
    );
    expect(isAgentBusy({ status: "idle", waitingOn: 2 })).toBe(true);
    expect(isAgentBusy({ status: "idle", waitingOn: 0 })).toBe(false);
  });

  it("trusts waitingOn over background work when both are present", () => {
    expect(
      deriveAgentStateBucket({ status: "idle", waitingOn: 0, backgroundWork: { count: 1 } }),
    ).toBe("done");
  });

  it("keeps waitingOn from changing a running turn", () => {
    expect(deriveAgentStateBucket({ status: "running", waitingOn: 2 })).toBe("running");
  });

  it("falls back to background work when an older daemon sends no waitingOn", () => {
    expect(deriveAgentStateBucket({ status: "idle", backgroundWork: { count: 1 } })).toBe(
      "waiting",
    );
  });

  it("keeps a running turn as running while background work is alive", () => {
    expect(deriveAgentStateBucket({ status: "running", backgroundWork: { count: 1 } })).toBe(
      "running",
    );
  });

  it("prioritizes pending permissions as needs_input", () => {
    expect(
      deriveAgentStateBucket({
        status: "idle",
        pendingPermissionCount: 1,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("needs_input");
  });

  it("keeps legacy permission attention in needs_input", () => {
    expect(
      deriveAgentStateBucket({
        status: "idle",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "permission",
      }),
    ).toBe("needs_input");
  });

  it("prioritizes error attention before running status", () => {
    expect(
      deriveAgentStateBucket({
        status: "running",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "error",
      }),
    ).toBe("failed");
  });

  it("treats an errored agent whose error was read as done", () => {
    expect(
      deriveAgentStateBucket({
        status: "error",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("done");
  });

  it("treats an errored agent with unread error attention as failed", () => {
    expect(
      deriveAgentStateBucket({
        status: "error",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "error",
      }),
    ).toBe("failed");
  });

  it("treats unread finished agents as attention", () => {
    expect(
      deriveAgentStateBucket({
        status: "idle",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("attention");
  });

  it("does not count initializing agents as running for workspace buckets", () => {
    expect(
      deriveAgentStateBucket({
        status: "initializing",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("done");
  });
});

describe("getWorkspaceStateBucketPriority", () => {
  it("orders active buckets before done", () => {
    expect(
      ["done", "attention", "waiting", "running", "failed", "needs_input"].sort(
        (left, right) =>
          getWorkspaceStateBucketPriority(left) - getWorkspaceStateBucketPriority(right),
      ),
    ).toEqual(["needs_input", "failed", "running", "waiting", "attention", "done"]);
  });
});

describe("agent busy predicates", () => {
  it("separates a running turn from counted background work", () => {
    const idleWithWork = { status: "idle", backgroundWork: { count: 1 } } as const;
    expect(isAgentTurnRunning(idleWithWork)).toBe(false);
    expect(isAgentBusy(idleWithWork)).toBe(true);
    expect(isAgentTurnRunning({ status: "running" })).toBe(true);
    expect(isAgentBusy({ status: "running" })).toBe(true);
    expect(isAgentBusy({ status: "idle", backgroundWork: { count: 1, runningCount: 0 } })).toBe(
      false,
    );
    expect(isAgentBusy({ status: "idle" })).toBe(false);
  });
});

// Published in @getpaseo/protocol 0.20.x; outside importers keep that answer.
describe("isAgentRunning", () => {
  it.each([
    [{ status: "running" }, true],
    [{ status: "idle", backgroundWork: { count: 1 } }, true],
    [{ status: "idle", backgroundWork: { count: 2, runningCount: 1 } }, true],
    [{ status: "idle", backgroundWork: { count: 1, runningCount: 0 } }, false],
    [{ status: "idle" }, false],
    [{ status: "initializing" }, false],
    [{ status: null }, false],
    // Awaited agents arrived after 0.20.x and never made this true.
    [{ status: "idle", waitingOn: 2 }, false],
  ] as const)("answers %j as 0.20.x did", (input, running) => {
    expect(isAgentRunning(input)).toBe(running);
  });
});

describe("getAgentStatusPriority", () => {
  it("keeps initializing agents ahead of completed agents in agent lists", () => {
    expect(getAgentStatusPriority({ status: "initializing" })).toBeLessThan(
      getAgentStatusPriority({ status: "idle" }),
    );
  });

  it("prioritizes pending permissions before errors and running agents", () => {
    const permission = getAgentStatusPriority({ status: "running", pendingPermissionCount: 1 });
    expect(permission).toBeLessThan(
      getAgentStatusPriority({
        status: "error",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "error",
      }),
    );
    expect(permission).toBeLessThan(
      getAgentStatusPriority({ status: "running", pendingPermissionCount: 0 }),
    );
  });

  it("ranks an errored agent with a read error alongside completed agents", () => {
    expect(getAgentStatusPriority({ status: "error", requiresAttention: false })).toBe(
      getAgentStatusPriority({ status: "idle" }),
    );
  });
});

describe("deriveLifecycleBucket — canonical lifecycle buckets (spec 01)", () => {
  function baseInput(overrides: Partial<LifecycleBucketInput> = {}): LifecycleBucketInput {
    return {
      pendingPermissionCount: 0,
      pendingProposalCount: 0,
      attentionReason: null,
      lastStatus: "idle",
      running: false,
      reviewState: "none",
      stopOrigin: null,
      ...overrides,
    };
  }

  it("idle, no run history -> idle", () => {
    expect(deriveLifecycleBucket(baseInput())).toBe("idle");
  });

  it("running -> running", () => {
    expect(deriveLifecycleBucket(baseInput({ running: true, lastStatus: "running" }))).toBe(
      "running",
    );
  });

  it("permission requested (live pendingPermissionCount > 0) -> needs_you", () => {
    expect(deriveLifecycleBucket(baseInput({ running: true, pendingPermissionCount: 1 }))).toBe(
      "needs_you",
    );
  });

  it("permission requested (attentionReason permission) -> needs_you", () => {
    expect(deriveLifecycleBucket(baseInput({ attentionReason: "permission" }))).toBe("needs_you");
  });

  it("error (lastStatus error) -> needs_you", () => {
    expect(deriveLifecycleBucket(baseInput({ lastStatus: "error" }))).toBe("needs_you");
  });

  it("error (attentionReason error) -> needs_you", () => {
    expect(deriveLifecycleBucket(baseInput({ attentionReason: "error" }))).toBe("needs_you");
  });

  it("a failed or cut-off last turn stays needs_you after it was read, until a run, a stop or Done", () => {
    const failed = { lastStatus: "closed", lastTurnFailed: true };
    expect(deriveLifecycleBucket(baseInput(failed))).toBe("needs_you");
    expect(deriveLifecycleBucket(baseInput({ ...failed, reviewState: "ready" }))).toBe("needs_you");
    expect(deriveLifecycleBucket(baseInput({ ...failed, running: true }))).toBe("running");
    expect(deriveLifecycleBucket(baseInput({ ...failed, stopOrigin: "user" }))).toBe("done");
    expect(deriveLifecycleBucket(baseInput({ ...failed, reviewState: "done" }))).toBe("done");
    expect(deriveLifecycleBucket(baseInput({ ...failed, reviewState: "cleared" }))).toBe("idle");
  });

  it("pending proposal -> needs_you", () => {
    expect(deriveLifecycleBucket(baseInput({ pendingProposalCount: 1 }))).toBe("needs_you");
  });

  it("clean finish (reviewState ready) -> ready", () => {
    expect(deriveLifecycleBucket(baseInput({ reviewState: "ready" }))).toBe("ready");
  });

  it("finish + verdict done -> done", () => {
    expect(deriveLifecycleBucket(baseInput({ reviewState: "done" }))).toBe("done");
  });

  it("finish + aged out (reviewState done) -> done", () => {
    expect(deriveLifecycleBucket(baseInput({ reviewState: "done" }))).toBe("done");
  });

  it("user-stop, no review -> done (stopped-by-user)", () => {
    expect(deriveLifecycleBucket(baseInput({ stopOrigin: "user", reviewState: "none" }))).toBe(
      "done",
    );
  });

  it("user-stop with reviewState cleared -> idle", () => {
    expect(deriveLifecycleBucket(baseInput({ stopOrigin: "user", reviewState: "cleared" }))).toBe(
      "idle",
    );
  });

  it("user-stop then new run -> running", () => {
    expect(
      deriveLifecycleBucket(
        baseInput({ stopOrigin: "user", running: true, lastStatus: "running" }),
      ),
    ).toBe("running");
  });

  it("delegated worker finish -> ready", () => {
    expect(deriveLifecycleBucket(baseInput({ reviewState: "ready" }))).toBe("ready");
  });

  it("second finish after verdict -> ready (re-marked)", () => {
    expect(deriveLifecycleBucket(baseInput({ reviewState: "ready" }))).toBe("ready");
  });

  it("COMPAT(finished-attention): old records with attentionReason finished do NOT drive needs_you", () => {
    expect(
      deriveLifecycleBucket(baseInput({ attentionReason: "finished", reviewState: "ready" })),
    ).toBe("ready");
    expect(
      deriveLifecycleBucket(baseInput({ attentionReason: "finished", reviewState: "done" })),
    ).toBe("done");
    expect(
      deriveLifecycleBucket(baseInput({ attentionReason: "finished", reviewState: "none" })),
    ).toBe("idle");
  });

  it("user-stop excludes rule 1 so error/permission/proposals do not land stopped agent in needs_you", () => {
    expect(
      deriveLifecycleBucket(
        baseInput({
          stopOrigin: "user",
          lastStatus: "error",
          attentionReason: "error",
          reviewState: "none",
        }),
      ),
    ).toBe("done");
  });
});
