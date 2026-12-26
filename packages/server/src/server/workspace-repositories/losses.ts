import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { runGitCommand } from "../../utils/run-git-command.js";
import { discoverRepositories, readGitDir, type RepositoryLocation } from "./discovery.js";

export const LOSS_CHECK_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
};

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/** Work in one repository that exists nowhere else once the worktree is deleted. */
export interface RepositoryLoss {
  /** POSIX path from the worktree root; empty for the worktree itself. */
  path: string;
  absolutePath: string;
  /** Edited, staged and untracked files. Ignored files and moved submodules are not counted. */
  files: number;
  untrackedFiles: string[];
  /** Commits no remote is known to have and the main checkout does not hold. */
  commits: number;
  stashes: number;
  /** Another repository's linked worktree, checked out inside this one. */
  isNestedWorktree: boolean;
}

interface GitDirectory {
  path: string;
  gitDir: string;
  commonDir: string;
}

interface MainRepository extends GitDirectory {
  url: string | null;
}

interface Refs {
  heads: string[];
  remotes: string[];
  all: string[];
  /** HEADs on no branch, of the repository and of every worktree linked to it. */
  detachedHeads: string[];
  /** What the last fetch received, which can be a commit no ref names, such as a pull request's. */
  fetched: string[];
  hasStash: boolean;
}

/**
 * What deleting a worktree would lose, for the worktree and every repository nested in it.
 * Repositories with nothing to lose are left out.
 *
 * Git keeps a submodule's own repository in `<main>/.git/worktrees/<name>/modules`, and a clone
 * keeps its own inside the worktree. Both go with the worktree, along with their branches and
 * stashes. The worktree's own commits stay in the main repository.
 */
export async function findWorktreeLosses(worktreePath: string): Promise<RepositoryLoss[]> {
  const locations = await discoverRepositories(worktreePath);
  const root = locations.find((location) => location.path === "");
  if (!root || root.absolutePath !== resolve(worktreePath)) {
    throw new Error("Git could not check the worktree for uncommitted changes.");
  }
  const check = new CommitCheck(root, await realpath(worktreePath), await realpath(root.gitDir));
  const known = new Set(locations.map((location) => location.absolutePath));

  const inspected: RepositoryLocation[] = [];
  const inspect = async (location: RepositoryLocation): Promise<RepositoryLoss[]> => {
    inspected.push(location);
    const [status, commits] = await Promise.all([readStatus(location), check.inspect(location)]);
    // Git reports a repository it does not track as a directory. Discovery walks a few levels
    // down; this finds the ones below that.
    const deeper = status.repositories.filter((path) => !known.has(path));
    for (const path of deeper) known.add(path);
    const nested = await Promise.all(
      deeper.map(async (path) => {
        const prefix = toPosix(relative(worktreePath, path));
        const found = (await discoverRepositories(path)).filter(
          (entry) => entry.path === "" || !known.has(entry.absolutePath),
        );
        for (const entry of found) known.add(entry.absolutePath);
        return Promise.all(
          found.map((entry) =>
            inspect({ ...entry, path: entry.path ? `${prefix}/${entry.path}` : prefix }),
          ),
        );
      }),
    );
    const loss: RepositoryLoss = {
      path: location.path,
      absolutePath: location.absolutePath,
      files: status.files,
      untrackedFiles: status.untrackedFiles,
      ...commits,
      isNestedWorktree: location !== root && location.gitDir !== location.commonDir,
    };
    return [loss, ...nested.flat(2)];
  };

  const checkedOut = await Promise.all(locations.map(inspect));
  const leftovers = await Promise.all(
    (await findLeftoverRepositories(inspected, root)).map(async (directory) => {
      const { commits, stashes } = await check.inspect(directory);
      return {
        path: directory.path,
        absolutePath: directory.gitDir,
        files: 0,
        untrackedFiles: [],
        commits,
        stashes,
        isNestedWorktree: false,
      };
    }),
  );
  return [...checkedOut.flat(), ...leftovers]
    .filter((loss) => loss.files + loss.commits + loss.stashes > 0 || loss.isNestedWorktree)
    .sort((left, right) => (left.path < right.path ? -1 : 1));
}

/** Counts commits and stashes that only a repository deleted with the worktree holds. */
class CommitCheck {
  private readonly refs = new Map<string, Promise<Refs>>();
  private mainRepositories: Promise<MainRepository[]> | null = null;

  constructor(
    private readonly root: RepositoryLocation,
    private readonly worktreePath: string,
    private readonly rootGitDir: string,
  ) {}

  async inspect(repository: GitDirectory): Promise<{ commits: number; stashes: number }> {
    const isLinkedWorktree = repository.gitDir !== repository.commonDir;
    // Archive keeps the worktree's own HEAD under refs/paseo/kept-commits.
    if (repository.path === "" && isLinkedWorktree) return { commits: 0, stashes: 0 };
    // Either the repository outlives the worktree and only a linked checkout's detached HEAD goes,
    // or it goes too, and its own check covers the checkouts linked to it.
    if (isLinkedWorktree === (await this.isDeleted(repository.commonDir))) {
      return { commits: 0, stashes: 0 };
    }

    const own = await this.readRefs(repository.commonDir);
    const tips = isLinkedWorktree
      ? await readDetachedHeads([repository.gitDir])
      : [...own.heads, ...own.detachedHeads];
    const stashes = own.hasStash && !isLinkedWorktree ? await countStashes(repository) : 0;

    const kept = new Set([...(isLinkedWorktree ? own.all : own.remotes), ...own.fetched]);
    if (tips.every((tip) => kept.has(tip))) return { commits: 0, stashes };

    // A submodule cloned from the main checkout starts with remote refs older than its commits.
    // The main checkout's copy of the same repository has the newer ones.
    const copies = await this.findMainCopies(repository);
    for (const copy of copies) {
      const refs = await this.readRefs(copy.commonDir);
      for (const id of [...refs.all, ...refs.detachedHeads, ...refs.fetched]) kept.add(id);
    }
    const unknown = tips.filter((tip) => !kept.has(tip));
    if (unknown.length === 0) return { commits: 0, stashes };

    const { stdout } = await runGitCommand(
      // A ref can name an object the repository no longer has.
      ["rev-list", "--count", "--ignore-missing", "--stdin"],
      {
        cwd: repository.gitDir,
        input: [...unknown, ...Array.from(kept, (id) => `^${id}`), ""].join("\n"),
        envOverlay: {
          ...LOSS_CHECK_GIT_ENV,
          GIT_DIR: repository.gitDir,
          // The configured work tree is gone when a submodule is no longer checked out.
          GIT_WORK_TREE: repository.gitDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: copies
            .map((copy) => join(copy.commonDir, "objects"))
            .join(delimiter),
        },
      },
    ).catch(() => {
      throw new Error(`Git could not check ${repository.path || "the worktree"} for commits.`);
    });
    return { commits: Number(stdout.trim()), stashes };
  }

  private async isDeleted(commonDir: string): Promise<boolean> {
    const path = await realpath(commonDir);
    const isLinked = this.root.gitDir !== this.root.commonDir;
    return isInside(this.worktreePath, path) || (isLinked && isInside(this.rootGitDir, path));
  }

  private async findMainCopies(repository: GitDirectory): Promise<MainRepository[]> {
    if (this.root.gitDir === this.root.commonDir) return [];
    this.mainRepositories ??= this.listMainRepositories();
    const [repositories, url, clone] = await Promise.all([
      this.mainRepositories,
      readRemoteUrl(repository.commonDir),
      basename(this.root.commonDir) === ".git"
        ? readGitDir(join(dirname(this.root.commonDir), repository.path))
        : null,
    ]);
    const copies = repositories.filter(
      (candidate) => candidate.path === repository.path || (url && candidate.url === url),
    );
    if (clone && !copies.some((copy) => copy.gitDir === clone)) {
      copies.push({ path: repository.path, gitDir: clone, commonDir: clone, url });
    }
    return copies;
  }

  private async listMainRepositories(): Promise<MainRepository[]> {
    const directories = await findGitDirectories(join(this.root.commonDir, "modules"));
    return Promise.all(
      directories.map(async ({ path, gitDir }) => ({
        path,
        gitDir,
        commonDir: gitDir,
        url: await readRemoteUrl(gitDir),
      })),
    );
  }

  private readRefs(commonDir: string): Promise<Refs> {
    let refs = this.refs.get(commonDir);
    if (!refs) {
      refs = readRefs(commonDir);
      this.refs.set(commonDir, refs);
    }
    return refs;
  }
}

async function readStatus(
  location: RepositoryLocation,
): Promise<{ files: number; untrackedFiles: string[]; repositories: string[] }> {
  const { stdout } = await runGitCommand(
    // Every nested repository gets its own status. `all` keeps a submodule that sits on another
    // commit from counting as a changed file of its parent.
    ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=all"],
    { cwd: location.absolutePath, envOverlay: LOSS_CHECK_GIT_ENV },
  ).catch(() => {
    throw new Error(
      `Git could not check ${location.path || "the worktree"} for uncommitted changes.`,
    );
  });
  const tokens = stdout.split("\0");
  let files = 0;
  const untrackedFiles: string[] = [];
  const repositories: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    if (code === "??" && path.endsWith("/")) {
      repositories.push(join(location.absolutePath, path.slice(0, -1)));
      continue;
    }
    files += 1;
    if (code === "??") untrackedFiles.push(path);
    // The original path of a rename or copy follows as its own token.
    if (/[RC]/.test(code)) index += 1;
  }
  return { files, untrackedFiles, repositories };
}

/** Submodule repositories Git kept after the submodule was removed from the working tree. */
async function findLeftoverRepositories(
  locations: RepositoryLocation[],
  root: RepositoryLocation,
): Promise<GitDirectory[]> {
  const checkedOut = new Set(locations.map((location) => location.gitDir));
  const owners = locations.filter(
    (location) => location === root || location.gitDir === join(location.absolutePath, ".git"),
  );
  const found = await Promise.all(
    owners.map(async (owner) =>
      (await findGitDirectories(join(owner.gitDir, "modules"))).map(({ path, gitDir }) => ({
        path: owner.path ? `${owner.path}/${path}` : path,
        gitDir,
        commonDir: gitDir,
      })),
    ),
  );
  return found.flat().filter(({ gitDir }) => !checkedOut.has(gitDir));
}

/** Repositories below a `modules` directory, named the way their submodules nest. */
async function findGitDirectories(
  directory: string,
  prefix = "",
): Promise<Array<{ path: string; gitDir: string }>> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const gitDir = join(directory, entry.name);
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        // A submodule named `app/core` puts a plain directory above its repository.
        if (!(await exists(join(gitDir, "HEAD")))) return findGitDirectories(gitDir, path);
        const nested = await findGitDirectories(join(gitDir, "modules"), path);
        nested.unshift({ path, gitDir });
        return nested;
      }),
  );
  return found.flat();
}

async function readRefs(commonDir: string): Promise<Refs> {
  const linked = await readdir(join(commonDir, "worktrees")).catch(() => []);
  const [named, detachedHeads, fetchHead] = await Promise.all([
    readNamedRefs(commonDir),
    readDetachedHeads([commonDir, ...linked.map((name) => join(commonDir, "worktrees", name))]),
    readOptional(join(commonDir, "FETCH_HEAD")),
  ]);
  const under = (prefix: string) =>
    named.filter(([name]) => name.startsWith(prefix)).map(([, id]) => id);
  return {
    heads: under("refs/heads/"),
    remotes: under("refs/remotes/"),
    all: named.map(([, id]) => id),
    detachedHeads,
    fetched: fetchHead
      .split("\n")
      .map((line) => line.split("\t")[0]!)
      .filter((id) => OBJECT_ID.test(id)),
    hasStash: named.some(([name]) => name === "refs/stash"),
  };
}

async function readNamedRefs(commonDir: string): Promise<Array<[name: string, id: string]>> {
  if (await exists(join(commonDir, "reftable"))) {
    const { stdout } = await runGitCommand(["for-each-ref", "--format=%(refname) %(objectname)"], {
      cwd: commonDir,
      envOverlay: { ...LOSS_CHECK_GIT_ENV, GIT_DIR: commonDir, GIT_WORK_TREE: commonDir },
    });
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ") as [string, string]);
  }
  const refs = new Map<string, string>();
  for (const line of (await readOptional(join(commonDir, "packed-refs"))).split("\n")) {
    const [id, name] = line.split(" ");
    if (name && OBJECT_ID.test(id!)) refs.set(name, id!);
  }
  const files = await readdir(join(commonDir, "refs"), {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  await Promise.all(
    files
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const id = (await readOptional(path)).trim();
        // A loose ref replaces the packed one of the same name.
        if (OBJECT_ID.test(id)) refs.set(toPosix(relative(commonDir, path)), id);
      }),
  );
  return [...refs];
}

async function readDetachedHeads(gitDirs: string[]): Promise<string[]> {
  const heads = await Promise.all(gitDirs.map((gitDir) => readOptional(join(gitDir, "HEAD"))));
  return heads.map((head) => head.trim()).filter((head) => OBJECT_ID.test(head));
}

async function countStashes(repository: GitDirectory): Promise<number> {
  const log = await readOptional(join(repository.commonDir, "logs", "refs", "stash"));
  return Math.max(1, log.split("\n").filter(Boolean).length);
}

async function readRemoteUrl(commonDir: string): Promise<string | null> {
  const config = await readOptional(join(commonDir, "config"));
  return /^\s*\[remote "origin"\][^[]*?^\s*url\s*=\s*(.+?)\s*$/m.exec(config)?.[1] ?? null;
}

async function readOptional(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}
