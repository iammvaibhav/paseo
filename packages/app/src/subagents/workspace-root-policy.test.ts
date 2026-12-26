import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { describe, expect, it } from "vitest";
import { isWorkspaceRootAgent } from "./workspace-root-policy";

const SERVER_ID = "srv_local";

function agent(input: {
  parentAgentId: string | null;
  workspaceId: string;
  labels?: Record<string, string>;
}) {
  return {
    serverId: SERVER_ID,
    parentAgentId: input.parentAgentId,
    workspaceId: input.workspaceId,
    labels: input.labels ?? {},
  };
}

describe("isWorkspaceRootAgent", () => {
  it("treats an agent with no parent as a root agent", () => {
    expect(
      isWorkspaceRootAgent(agent({ parentAgentId: null, workspaceId: "wks_1" }), undefined),
    ).toBe(true);
  });

  it("treats a child in the parent's workspace as nested", () => {
    expect(
      isWorkspaceRootAgent(agent({ parentAgentId: "p1", workspaceId: "wks_1" }), {
        workspaceId: "wks_1",
      }),
    ).toBe(false);
  });

  it("treats a child in a different workspace as a root agent", () => {
    expect(
      isWorkspaceRootAgent(agent({ parentAgentId: "p1", workspaceId: "wks_2" }), {
        workspaceId: "wks_1",
      }),
    ).toBe(true);
  });

  it("treats a child whose parent is not on this host as a root agent", () => {
    // Mission Control dispatches carry paseo.parent-agent-id pointing at a
    // Commander on another host. With the parent unresolvable the agent used
    // to be hidden from its own workspace entirely.
    expect(
      isWorkspaceRootAgent(
        agent({
          parentAgentId: "p1",
          workspaceId: "wks_2",
          labels: { "paseo.parent-agent-id": "p1" },
        }),
        undefined,
      ),
    ).toBe(true);
  });

  it("keeps a child nested while a parent labelled on this host is still loading", () => {
    const labels = parentAddressLabels({ serverId: SERVER_ID, agentId: "p1" });
    expect(
      isWorkspaceRootAgent(agent({ parentAgentId: "p1", workspaceId: "wks_2", labels }), undefined),
    ).toBe(false);
  });
});
