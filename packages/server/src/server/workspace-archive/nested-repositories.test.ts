import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startGitCommandMetrics, stopGitCommandMetrics } from "../../utils/run-git-command.js";
import { createWorktree } from "../../utils/worktree.js";
import type { ForgeService } from "../../services/forge-service.js";
import { createTestProjectConfigStore } from "../../test-utils/project-config-store.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { WorkspaceArchiveOperations } from "../workspace-archive-operations.js";
import type { ActiveWorkspaceRef, ArchiveDependencies } from "../workspace-archive-service.js";
import { createWorkspaceArchive, type WorkspaceArchive } from "./index.js";

const WORKSPACE_ID = "wks_nested";

let sandbox: string;
let main: string;
let worktree: string;
let archive: WorkspaceArchive;
const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", `add ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

function createOrigin(name: string): string {
  const path = join(sandbox, "origins", name);
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", "main");
  commit(path, "README.md");
  return path;
}

function createArchive(): WorkspaceArchive {
  let active: ActiveWorkspaceRef[] = [
    {
      workspaceId: WORKSPACE_ID,
      cwd: worktree,
      kind: "worktree",
      worktreeRoot: worktree,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: main,
    },
  ];
  const dependencies: ArchiveDependencies = {
    paseoHome: join(sandbox, ".paseo"),
    lifecycle: null,
    workspaceArchiveOperations: new WorkspaceArchiveOperations(),
    github: { invalidate: vi.fn() } as unknown as ForgeService,
    workspaceGitService: { invalidateWorktrees: vi.fn(), scheduleRefreshForCwd: vi.fn() },
    projectConfigStore: createTestProjectConfigStore(),
    agentManager: {
      listAgents: () => [],
      getAgent: () => null,
      archiveAgent: vi.fn(),
      archiveSnapshot: vi.fn(),
    } as unknown as ArchiveDependencies["agentManager"],
    agentStorage: { listByWorkspace: async () => [] },
    findWorkspaceIdForCwd: async () => null,
    listActiveWorkspaces: async () => active,
    archiveWorkspaceRecord: async (workspaceId) => {
      active = active.filter((workspace) => workspace.workspaceId !== workspaceId);
    },
    emitWorkspaceUpdatesForWorkspaceIds: async () => undefined,
    markWorkspaceArchiving: vi.fn(),
    clearWorkspaceArchiving: vi.fn(),
    killTerminalsForWorkspace: async () => undefined,
    stopWorkspaceSetup: async () => undefined,
    assertWorkspaceAutomationAllowed: async () => undefined,
    isCheckoutUntrusted: async () => false,
  };
  return createWorkspaceArchive(dependencies);
}

async function messages(): Promise<string[]> {
  const [entry] = await archive.inspect([WORKSPACE_ID]);
  expect(entry!.error).toBeNull();
  return entry!.warnings.map((warning) => warning.message);
}

const runArchive = (force = false) =>
  archive.archive({
    scope: { kind: "workspace", workspaceId: WORKSPACE_ID },
    requestId: "test",
    force,
  });

/** Whether any repository left on disk can still produce the commit. */
function commitSurvives(id: string): boolean {
  const gitDirs = execFileSync("find", [sandbox, "-name", "HEAD", "-not", "-path", "*/logs/*"])
    .toString()
    .split("\n")
    .filter((path) => path && !path.includes("/refs/"))
    .map((path) => path.slice(0, -"/HEAD".length))
    .filter((path) => existsSync(join(path, "objects")));
  return gitDirs.some((gitDir) => {
    try {
      execFileSync("git", ["--git-dir", gitDir, "--work-tree", gitDir, "cat-file", "-e", id], {
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  });
}

/** stackmod's shape: portal with app/core inside it, hidden from `git status`, in a worktree. */
beforeEach(async () => {
  sandbox = createTempDirSync("archive-nested-");
  process.env.GIT_CONFIG_GLOBAL = join(sandbox, "gitconfig");
  writeFileSync(
    process.env.GIT_CONFIG_GLOBAL,
    '[user]\n\tname = Test\n\temail = test@example.com\n[protocol "file"]\n\tallow = always\n',
  );
  const core = createOrigin("core");
  const portal = createOrigin("portal");
  git(portal, "submodule", "add", core, "app/core");
  git(portal, "commit", "-m", "add core");
  const stackmod = createOrigin("stackmod");
  git(stackmod, "submodule", "add", portal, "portal");
  git(stackmod, "commit", "-m", "add portal");
  main = join(sandbox, "main");
  git(sandbox, "clone", "--recurse-submodules", stackmod, main);
  git(main, "config", "diff.ignoreSubmodules", "all");
  ({ worktreePath: worktree } = await createWorktree({
    cwd: main,
    worktreeSlug: "nested",
    paseoHome: join(sandbox, ".paseo"),
    source: { kind: "branch-off", branchName: "nested", baseBranch: "main" },
  }));
  git(worktree, "submodule", "update", "--init", "--recursive");
  archive = createArchive();
});

afterEach(() => {
  if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
});

describe("archiving a worktree with nested repositories", () => {
  it("archives without a warning when submodules only sit on another commit", async () => {
    const newer = commit(join(sandbox, "origins", "portal"), "newer.txt");
    git(join(worktree, "portal"), "fetch", "origin");
    git(join(worktree, "portal"), "checkout", newer);
    expect(git(worktree, "status", "--porcelain", "--ignore-submodules=none")).toBe("M portal");

    expect(await messages()).toEqual([]);
    expect(await runArchive()).toMatchObject({ status: "archived", removedDirectory: true });
    expect(existsSync(worktree)).toBe(false);
  });

  it("names the repository that holds edited and untracked files", async () => {
    writeFileSync(join(worktree, "portal", "README.md"), "edited\n");
    writeFileSync(join(worktree, "portal", "app", "core", "new.txt"), "one\n");
    writeFileSync(join(worktree, "portal", "app", "core", "newer.txt"), "two\n");

    const [entry] = await archive.inspect([WORKSPACE_ID]);
    expect(entry!.warnings).toEqual([
      {
        code: "worktree.uncommitted_changes",
        params: { files: 1, additions: 1, deletions: 1, repository: "portal" },
        message: "1 uncommitted file in portal will be deleted.",
      },
      {
        code: "worktree.uncommitted_changes",
        params: { files: 2, additions: 2, deletions: 0, repository: "portal/app/core" },
        message: "2 uncommitted files in portal/app/core will be deleted.",
      },
    ]);
    expect((await runArchive()).status).toBe("blocked");
    expect(readFileSync(join(worktree, "portal", "README.md"), "utf8")).toBe("edited\n");
  });

  it("leaves ignored files out and counts files of the worktree itself", async () => {
    git(join(worktree, "portal"), "config", "core.excludesFile", join(sandbox, "excludes"));
    writeFileSync(join(sandbox, "excludes"), "*.log\n");
    writeFileSync(join(worktree, "portal", "debug.log"), "noise\n");
    expect(await messages()).toEqual([]);

    writeFileSync(join(worktree, "note.txt"), "note\n");
    expect(await messages()).toEqual(["1 file has uncommitted changes that will be deleted."]);
  });

  it("warns about submodule commits that archiving destroys, whatever holds them", async () => {
    const portal = join(worktree, "portal");
    git(portal, "checkout", "-b", "feature");
    const onBranch = commit(portal, "on-branch.txt");
    git(portal, "checkout", "--detach", "origin/main");
    const detached = commit(portal, "detached.txt");

    expect(await messages()).toEqual(["2 commits in portal are on no remote and will be deleted."]);
    expect((await runArchive()).status).toBe("blocked");
    expect(await runArchive(true)).toMatchObject({ status: "archived", removedDirectory: true });
    expect([commitSurvives(onBranch), commitSurvives(detached)]).toEqual([false, false]);
  });

  it("does not warn about commits a remote or the main checkout has", async () => {
    const portal = join(worktree, "portal");
    git(portal, "checkout", "-b", "pushed");
    const pushed = commit(portal, "pushed.txt");
    git(portal, "push", "origin", "pushed");
    const core = join(portal, "app", "core");
    const kept = commit(join(main, "portal", "app", "core"), "kept.txt");
    git(core, "fetch", join(main, "portal", "app", "core"), "HEAD");
    git(core, "checkout", "-b", "kept", kept);
    rmSync(join(git(core, "rev-parse", "--absolute-git-dir"), "FETCH_HEAD"));
    commit(worktree, "own.txt");
    const own = git(worktree, "rev-parse", "HEAD");

    expect(await messages()).toEqual([]);
    expect(await runArchive()).toMatchObject({ status: "archived", removedDirectory: true });
    expect([pushed, kept, own].map(commitSurvives)).toEqual([true, true, true]);
    expect(git(main, "branch", "--list", "nested")).toContain("nested");
  });

  it("accepts a commit that was fetched without a ref, such as a pull request's", async () => {
    const origin = join(sandbox, "origins", "portal");
    git(origin, "checkout", "--detach");
    const head = commit(origin, "pull-request.txt");
    git(origin, "update-ref", "refs/pull/1/head", head);
    git(origin, "checkout", "main");
    const portal = join(worktree, "portal");
    git(portal, "fetch", "origin", "refs/pull/1/head");
    git(portal, "checkout", head);
    expect(await messages()).toEqual([]);
  });

  it("warns about stashes in a submodule but not about the worktree's own", async () => {
    writeFileSync(join(worktree, "README.md"), "root\n");
    git(worktree, "stash");
    const rootStash = git(worktree, "rev-parse", "refs/stash");
    const portal = join(worktree, "portal");
    for (const text of ["one\n", "two\n"]) {
      writeFileSync(join(portal, "README.md"), text);
      git(portal, "stash");
    }
    const portalStash = git(portal, "rev-parse", "refs/stash");

    expect(await messages()).toEqual(["2 stashes in portal will be deleted."]);
    await runArchive(true);
    expect([commitSurvives(rootStash), commitSurvives(portalStash)]).toEqual([true, false]);
  });

  it("removes a clean nested clone silently and warns once it holds unpushed work", async () => {
    const clone = join(worktree, "tools", "deep", "er", "still", "clone");
    git(worktree, "clone", join(sandbox, "origins", "core"), clone);
    expect(await messages()).toEqual([]);

    const unpushed = commit(clone, "unpushed.txt");
    writeFileSync(join(clone, "draft.txt"), "draft\n");
    expect(await messages()).toEqual([
      "1 uncommitted file in tools/deep/er/still/clone will be deleted.",
      "1 commit in tools/deep/er/still/clone is on no remote and will be deleted.",
    ]);
    rmSync(join(clone, "draft.txt"));
    git(clone, "push", "origin", "HEAD:refs/heads/pushed");
    git(clone, "fetch", "origin");
    expect(await messages()).toEqual([]);
    expect(await runArchive()).toMatchObject({ status: "archived", removedDirectory: true });
    expect(commitSurvives(unpushed)).toBe(true);
  });

  it("destroys a nested clone's unpushed commit only when forced", async () => {
    const clone = join(worktree, "clone");
    git(worktree, "clone", join(sandbox, "origins", "core"), clone);
    const unpushed = commit(clone, "unpushed.txt");
    expect((await runArchive()).status).toBe("blocked");
    expect(commitSurvives(unpushed)).toBe(true);
    await runArchive(true);
    expect(commitSurvives(unpushed)).toBe(false);
  });

  it("checks a clone without commits and one whose repository is new", async () => {
    git(worktree, "init", "empty");
    writeFileSync(join(worktree, "empty", "draft.txt"), "draft\n");
    git(worktree, "init", "local");
    commit(join(worktree, "local"), "local.txt");
    expect(await messages()).toEqual([
      "1 uncommitted file in empty will be deleted.",
      "1 commit in local is on no remote and will be deleted.",
    ]);
  });

  it("finds commits in a submodule that is no longer checked out", async () => {
    const portal = join(worktree, "portal");
    git(portal, "checkout", "-b", "forgotten");
    const forgotten = commit(portal, "forgotten.txt");
    git(worktree, "submodule", "deinit", "--force", "portal");
    expect(await messages()).toEqual(["1 commit in portal is on no remote and will be deleted."]);
    await runArchive(true);
    expect(commitSurvives(forgotten)).toBe(false);
  });

  it("reports another repository's worktree nested inside, and keeps it unless forced", async () => {
    const nested = join(worktree, "other");
    git(main, "worktree", "add", "-b", "other", nested);
    expect(await messages()).toEqual(["The Git worktree at other will be deleted."]);
    expect((await runArchive()).status).toBe("blocked");
    expect(existsSync(nested)).toBe(true);
  });

  it("counts commits made in a submodule's worktree outside this one", async () => {
    const outside = join(sandbox, "outside");
    git(join(worktree, "portal"), "worktree", "add", "--detach", outside);
    const detached = commit(outside, "outside.txt");
    expect(await messages()).toEqual(["1 commit in portal is on no remote and will be deleted."]);
    await runArchive(true);
    expect(commitSurvives(detached)).toBe(false);
  });

  it("starts one Git process per repository when nothing was committed", async () => {
    startGitCommandMetrics();
    await messages();
    const { commands } = stopGitCommandMetrics();
    expect(commands.map((command) => command.args[0])).toEqual(["status", "status", "status"]);
  });
});
