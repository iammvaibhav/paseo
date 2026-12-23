import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRunGitCommand, type RunGitCommand } from "../../utils/run-git-command.js";
import { WorkspaceRepositories, type WorkingTreePathWatch } from "./index.js";

let sandbox: string;
let root: string;
let gitRuns: string[];
let nowMs: number;
let reportChange: (paths: readonly string[] | null) => void;
let unwatched: Set<string>;
let repositories: WorkspaceRepositories;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "pipe",
  }).toString();

function commit(cwd: string, file: string) {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", `add ${file}`);
}

function createOrigin(name: string): string {
  const path = join(sandbox, "origins", name);
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", "main");
  commit(path, "README.md");
  return path;
}

/** A root with a submodule, a submodule inside that one, and a clone nobody registered. */
beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "workspace-repositories-")));
  process.env.GIT_CONFIG_GLOBAL = join(sandbox, "gitconfig");
  writeFileSync(
    process.env.GIT_CONFIG_GLOBAL,
    '[user]\n\tname = Test\n\temail = test@example.com\n[protocol "file"]\n\tallow = always\n',
  );
  const core = createOrigin("core");
  const portal = createOrigin("portal");
  git(portal, "submodule", "add", core, "app/core");
  git(portal, "commit", "-m", "add core");
  const agentPlatform = createOrigin("agent-platform");
  const stackmod = createOrigin("stackmod");
  git(stackmod, "submodule", "add", portal, "portal");
  git(stackmod, "commit", "-m", "add portal");
  root = join(sandbox, "workspace");
  git(sandbox, "clone", "--recurse-submodules", stackmod, root);
  git(join(root, "portal"), "checkout", "main");
  git(root, "clone", agentPlatform, "agent-platform");

  gitRuns = [];
  nowMs = 0;
  unwatched = new Set();
  const runGit = createRunGitCommand("test");
  const runGitCommand: RunGitCommand = (args, options) => {
    gitRuns.push(`${options.cwd.slice(root.length + 1) || "root"}: ${args[0]}`);
    return runGit(args, options);
  };
  const watch: WorkingTreePathWatch = {
    watches: (path) => !unwatched.has(path),
    unsubscribe: () => {},
  };
  repositories = new WorkspaceRepositories({
    runGitCommand,
    watchPaths: async (_cwd, onChange) => {
      reportChange = onChange;
      return watch;
    },
    now: () => nowMs,
    logger: pino({ level: "silent" }),
  });
});

afterEach(() => {
  repositories.dispose();
  delete process.env.GIT_CONFIG_GLOBAL;
  rmSync(sandbox, { recursive: true, force: true });
});

async function changesByPath() {
  const listed = await repositories.list(root, { includeChanges: true });
  return Object.fromEntries(listed.map((entry) => [entry.path, entry.changes]));
}

const CLEAN = { uncommitted: false, commitsAhead: 0 };

describe("workspace repositories", () => {
  it("lists submodules, nested submodules and unregistered clones without running Git", async () => {
    git(join(root, "agent-platform"), "checkout", "-b", "feature");

    const listed = await repositories.list(root, { includeChanges: false });

    expect(listed).toMatchObject([
      { path: "", parentPath: null, kind: "workspace", branch: "main", isDefaultBranch: true },
      { path: "agent-platform", parentPath: null, kind: "repository", branch: "feature" },
      { path: "portal", parentPath: null, kind: "submodule", isDefaultBranch: true },
      { path: "portal/app/core", parentPath: "portal", kind: "submodule", branch: null },
    ]);
    expect(listed[1]!.isDefaultBranch).toBe(false);
    expect(gitRuns).toEqual([]);
  });

  it("leaves out a submodule that is not checked out", async () => {
    git(join(root, "portal"), "submodule", "deinit", "-f", "app/core");

    const listed = await repositories.list(root, { includeChanges: false });

    expect(listed.map((entry) => entry.path)).toEqual(["", "agent-platform", "portal"]);
  });

  it("lists a linked worktree of another repository", async () => {
    git(join(sandbox, "origins", "core"), "worktree", "add", "-b", "wip", join(root, "core-wip"));

    const listed = await repositories.list(root, { includeChanges: false });

    expect(listed.find((entry) => entry.path === "core-wip")).toMatchObject({
      kind: "repository",
      branch: "wip",
    });
  });

  it("reports edits, untracked files and commits in the repository that holds them", async () => {
    writeFileSync(join(root, "portal", "app", "core", "README.md"), "edited\n");
    git(join(root, "agent-platform"), "checkout", "-b", "feature");
    commit(join(root, "agent-platform"), "feature.txt");

    expect(await changesByPath()).toEqual({
      // The unregistered clone is untracked in the root, but it has a row of its own.
      "": CLEAN,
      "agent-platform": { uncommitted: false, commitsAhead: 1 },
      portal: CLEAN,
      "portal/app/core": { uncommitted: true, commitsAhead: 0 },
    });
  });

  it("runs Git again only in the repository an edit touched", async () => {
    await changesByPath();
    gitRuns.length = 0;
    await changesByPath();
    expect(gitRuns).toEqual([]);

    const edited = join(root, "portal", "app", "core", "README.md");
    writeFileSync(edited, "edited\n");
    reportChange([edited]);

    expect((await changesByPath())["portal/app/core"]).toEqual({
      uncommitted: true,
      commitsAhead: 0,
    });
    expect(gitRuns).toEqual(["portal/app/core: status"]);
  });

  it("notices a commit, which the working tree watch does not report", async () => {
    const platform = join(root, "agent-platform");
    git(platform, "checkout", "-b", "feature");
    await changesByPath();
    git(platform, "commit", "--allow-empty", "-m", "empty");

    expect((await changesByPath())["agent-platform"]).toEqual({
      uncommitted: false,
      commitsAhead: 1,
    });
  });

  it("does not keep a reading that an edit overtook", async () => {
    const edited = join(root, "agent-platform", "README.md");
    await repositories.list(root, { includeChanges: false });
    const overtaken = changesByPath();
    await expect.poll(() => gitRuns).toContain("agent-platform: status");
    writeFileSync(edited, "edited\n");
    reportChange([edited]);
    await overtaken;

    expect((await changesByPath())["agent-platform"]).toEqual({
      uncommitted: true,
      commitsAhead: 0,
    });
  });

  it("re-reads a repository nobody watches after a minute", async () => {
    const platform = join(root, "agent-platform");
    unwatched.add(platform);
    await changesByPath();
    writeFileSync(join(platform, "README.md"), "edited\n");
    gitRuns.length = 0;

    nowMs = 30_000;
    await changesByPath();
    expect(gitRuns).toEqual([]);

    nowMs = 61_000;
    expect((await changesByPath())["agent-platform"]).toMatchObject({ uncommitted: true });
    expect(gitRuns).toEqual(["agent-platform: status"]);
  });
});
