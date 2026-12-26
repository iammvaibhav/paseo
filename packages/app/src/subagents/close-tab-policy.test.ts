import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { describe, expect, it } from "vitest";
import { resolveCloseAgentTabPolicy } from "./close-tab-policy";

function makeAgent(
  overrides: Partial<{
    serverId: string;
    workspaceId: string | undefined;
    parentAgentId: string | null;
    labels: Record<string, string>;
    archivedAt: Date | null;
  }> = {},
) {
  return {
    serverId: "srv-1",
    workspaceId: "ws-1",
    parentAgentId: null,
    labels: {
      ...(overrides.parentAgentId ? { [PARENT_AGENT_ID_LABEL]: overrides.parentAgentId } : {}),
      ...overrides.labels,
    },
    archivedAt: null,
    ...overrides,
    ...(overrides.labels || overrides.parentAgentId
      ? {
          labels: {
            ...(overrides.parentAgentId
              ? { [PARENT_AGENT_ID_LABEL]: overrides.parentAgentId }
              : {}),
            ...overrides.labels,
          },
        }
      : {}),
  };
}

describe("resolveCloseAgentTabPolicy", () => {
  it("archives root agents when their tab closes", () => {
    expect(resolveCloseAgentTabPolicy(makeAgent({ parentAgentId: null }))).toEqual({
      kind: "archive-on-close",
    });
  });

  it("keeps same-workspace subagent tab close layout-only", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "parent-agent", workspaceId: "ws-1" }),
        {
          workspaceId: "ws-1",
        },
      ),
    ).toEqual({
      kind: "layout-only",
    });
  });

  it("archives cross-workspace subagents when their tab closes", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "parent-agent", workspaceId: "ws-child" }),
        { workspaceId: "ws-parent" },
      ),
    ).toEqual({
      kind: "archive-on-close",
    });
  });

  it("archives cross-host subagents when their tab closes", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({
          serverId: "srv-child",
          parentAgentId: "parent-agent",
          workspaceId: "ws-1",
          labels: { [PARENT_SERVER_ID_LABEL]: "srv-parent" },
        }),
        { workspaceId: "ws-1" },
      ),
    ).toEqual({
      kind: "archive-on-close",
    });
  });

  it("archives subagents whose parent is archived or unloaded", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "parent-agent", workspaceId: "ws-1" }),
        undefined,
      ),
    ).toEqual({
      kind: "archive-on-close",
    });
  });

  it("archives a Commander-dispatched worker whose parent record is not on this host", () => {
    // fleet_create_agent workers carry paseo.parent-agent-id pointing at a
    // Commander on another host. No parent record in this session, so the
    // worker is a root agent — the same test the sidebar uses for workspace
    // visibility — and its close archives like any other root agent.
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "commander-remote", workspaceId: "ws-1" }),
      ),
    ).toEqual({ kind: "archive-on-close" });
  });

  it("archives a Commander-dispatched worker whose parent IS on this host (the Commander's own host)", () => {
    // On the Commander's host the parent record resolves — and its labels
    // identify the Commander. Command parentage is not nesting: the worker
    // closes like a root agent even in the same workspace.
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "commander-local", workspaceId: "ws-1" }),
        { workspaceId: "ws-1", labels: { "paseo.mission-control": "commander" } },
      ),
    ).toEqual({ kind: "archive-on-close" });
  });

  it("keeps system-owned agents layout-only", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: null, labels: { "paseo.mission-control": "commander" } }),
      ),
    ).toEqual({ kind: "layout-only" });
  });
  it("keeps read-only archived agent preview tab close layout-only", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: null, archivedAt: new Date("2026-10-01T00:00:00.000Z") }),
      ),
    ).toEqual({
      kind: "layout-only",
    });
  });

  it("preserves the existing archive fallback when the agent is missing", () => {
    expect(resolveCloseAgentTabPolicy(null)).toEqual({ kind: "archive-on-close" });
    expect(resolveCloseAgentTabPolicy(undefined)).toEqual({ kind: "archive-on-close" });
  });
});
