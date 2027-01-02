import { describe, expect, it } from "vitest";
import { repositoriesWithOwnBranch, sortRepositoriesForPicker } from "./repository-list";
import { resolveActivePullRequest, type RepositoryPullRequest } from "./repository-pull-requests";
import type { WorkspaceRepository } from "./use-repositories-query";

function repository(path: string, overrides: Partial<WorkspaceRepository> = {}) {
  return {
    path,
    name: path,
    parentPath: null,
    kind: "submodule",
    branch: "main",
    isDefaultBranch: true,
    changes: { uncommitted: false, commitsAhead: 0 },
    ...overrides,
  } satisfies WorkspaceRepository;
}

function pullRequest(repositoryPath: string | null): RepositoryPullRequest {
  return {
    repositoryPath,
    cwd: `/repo/${repositoryPath ?? ""}`,
    branch: "feature",
    title: "Title",
    hint: { url: "https://github.com/acme/repo/pull/1", number: 1, state: "open", forge: "github" },
  };
}

describe("workspace repository lists", () => {
  it("puts the workspace's own repository first, then the ones with changes", () => {
    const sorted = sortRepositoriesForPicker([
      repository("alert-engine"),
      repository("portal", { changes: { uncommitted: false, commitsAhead: 2 } }),
      repository("core", { changes: null }),
      repository("agent-platform", { changes: { uncommitted: true, commitsAhead: 0 } }),
      repository(""),
    ]);

    expect(sorted.map((entry) => entry.path)).toEqual([
      "",
      "agent-platform",
      "portal",
      "alert-engine",
      "core",
    ]);
  });

  it("asks for pull requests only where a branch of its own is checked out", () => {
    const asked = repositoriesWithOwnBranch([
      repository("", { branch: "feature", isDefaultBranch: false }),
      repository("portal", { branch: "feature", isDefaultBranch: false }),
      repository("product"),
      repository("portal/app/core", { branch: null, isDefaultBranch: false }),
    ]);

    expect(asked.map((entry) => entry.path)).toEqual(["portal"]);
  });

  it("shows the selected repository's pull request, else the workspace's own, else any", () => {
    const [own, portal] = [pullRequest(null), pullRequest("portal")];

    expect(resolveActivePullRequest([own, portal], "portal")).toBe(portal);
    expect(resolveActivePullRequest([own, portal], "core")).toBe(own);
    expect(resolveActivePullRequest([portal], null)).toBe(portal);
    expect(resolveActivePullRequest([], null)).toBeNull();
  });
});
