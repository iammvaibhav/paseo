import { describe, expect, it } from "vitest";
import { resolveHistoryRestore } from "./resolve";

const active = {
  fromHistory: true,
  agent: { archivedAt: null },
  hasWorkspace: true,
  hasHydratedWorkspaces: true,
};

describe("History restore", () => {
  it("does not wake an active agent or infer archive from a cold list", () => {
    expect(resolveHistoryRestore(active)).toBeNull();
    expect(resolveHistoryRestore({ ...active, agent: undefined, hasWorkspace: false })).toBeNull();
    expect(
      resolveHistoryRestore({ ...active, hasHydratedWorkspaces: false, hasWorkspace: false }),
    ).toBeNull();
  });

  it("restores an archived agent only for an explicit History open", () => {
    const archived = { ...active, agent: { archivedAt: new Date(1) } };
    expect(resolveHistoryRestore(archived)).toBe("agent");
    expect(resolveHistoryRestore({ ...archived, fromHistory: false })).toBeNull();
  });

  it("recovers an active agent stranded in an archived workspace", () => {
    expect(resolveHistoryRestore({ ...active, hasWorkspace: false })).toBe("workspace");
  });
});
