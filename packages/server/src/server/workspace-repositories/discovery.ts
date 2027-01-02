import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** How far below a repository's root an unregistered repository is looked for. */
const MAX_DEPTH = 3;
const MAX_DIRECTORIES = 20_000;
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "venv",
  "__pycache__",
  "target",
  "dist",
  "build",
  "Pods",
]);

export interface RepositoryLocation {
  /** POSIX path from the workspace directory; empty for the workspace's own repository. */
  path: string;
  name: string;
  absolutePath: string;
  gitDir: string;
  commonDir: string;
  parentPath: string | null;
  kind: "workspace" | "submodule" | "repository";
}

export interface RepositoryHead {
  /** Null on a detached HEAD. */
  branch: string | null;
  /** The remote-tracking ref of origin's default branch, when origin names one. */
  defaultRef: string | null;
  isDefaultBranch: boolean;
  /** Changes whenever a commit, checkout, or staging happens; edits to files do not move it. */
  fingerprint: string;
}

/**
 * The workspace's own repository and every repository nested in it, found by reading directories
 * only. Submodules come from `.gitmodules`; clones and linked worktrees nobody registered come
 * from a bounded walk. Running `git submodule status --recursive` instead costs several processes
 * per submodule and never reports an unregistered clone.
 */
export async function discoverRepositories(workspaceRoot: string): Promise<RepositoryLocation[]> {
  const found: RepositoryLocation[] = [];
  const budget = { directories: MAX_DIRECTORIES };
  const ownRoot = await findOwnRepositoryRoot(workspaceRoot);
  const own = ownRoot
    ? await readLocation({
        workspaceRoot,
        absolutePath: ownRoot,
        path: "",
        parentPath: null,
        kind: "workspace",
      })
    : null;
  if (own) found.push(own);

  let level = [{ root: workspaceRoot, path: null as string | null }];
  while (level.length > 0) {
    const children = await Promise.all(
      level.map(async ({ root, path }) => {
        const [registered, unregistered] = await Promise.all([
          readSubmodulePaths(root),
          findUnregisteredRepositories(root, budget),
        ]);
        const kinds = new Map<string, "submodule" | "repository">();
        for (const candidate of unregistered) kinds.set(candidate, "repository");
        for (const candidate of registered) kinds.set(candidate, "submodule");
        return Promise.all(
          [...kinds].map(([absolutePath, kind]) =>
            readLocation({
              workspaceRoot,
              absolutePath,
              path: toPosix(relative(workspaceRoot, absolutePath)),
              parentPath: path,
              kind,
            }),
          ),
        );
      }),
    );
    const nested = children.flat().filter((entry) => entry !== null);
    found.push(...nested);
    level = nested.map((entry) => ({ root: entry.absolutePath, path: entry.path }));
  }
  return found.sort((left, right) => (left.path < right.path ? -1 : 1));
}

export async function readRepositoryHead(repository: RepositoryLocation): Promise<RepositoryHead> {
  const [head, originHead, index, reflog] = await Promise.all([
    readOptional(join(repository.gitDir, "HEAD")),
    readOptional(join(repository.commonDir, "refs", "remotes", "origin", "HEAD")),
    readChangeTime(join(repository.gitDir, "index")),
    readChangeTime(join(repository.gitDir, "logs", "HEAD")),
  ]);
  const branch = /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
  const defaultRef = /^ref: (refs\/remotes\/origin\/.+)$/m.exec(originHead)?.[1]?.trim() ?? null;
  return {
    branch,
    defaultRef,
    isDefaultBranch: defaultRef
      ? defaultRef === `refs/remotes/origin/${branch}`
      : branch === "main" || branch === "master",
    fingerprint: `${head.trim()}:${index}:${reflog}`,
  };
}

async function findOwnRepositoryRoot(start: string): Promise<string | null> {
  let current = resolve(start);
  for (;;) {
    if (await exists(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function findUnregisteredRepositories(
  root: string,
  budget: { directories: number },
): Promise<string[]> {
  const repositories: string[] = [];
  let level = [root];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth += 1) {
    budget.directories -= level.length;
    if (budget.directories < 0) break;
    const next = await Promise.all(
      level.map(async (directory) => {
        const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
        if (directory !== root && entries.some((entry) => entry.name === ".git")) {
          repositories.push(directory);
          return [];
        }
        if (depth === MAX_DEPTH) return [];
        return entries
          .filter(
            (entry) =>
              entry.isDirectory() &&
              !entry.name.startsWith(".") &&
              !SKIPPED_DIRECTORIES.has(entry.name),
          )
          .map((entry) => join(directory, entry.name));
      }),
    );
    level = next.flat();
  }
  return repositories;
}

async function readSubmodulePaths(root: string): Promise<string[]> {
  const config = await readOptional(join(root, ".gitmodules"));
  return Array.from(config.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm), (match) =>
    resolve(root, match[1]!.replace(/^"(.*)"$/, "$1")),
  ).filter((candidate) => candidate.startsWith(root + sep));
}

/** Deletion cannot use the picker's depth, directory or visibility limits. A linked checkout
 * under an ignored directory can move without Git updating its registration. */
export async function* repositoriesAtRisk(
  worktreePath: string,
): AsyncGenerator<RepositoryLocation> {
  const pending = [worktreePath];
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (entries.some((entry) => entry.name === ".git")) {
      const path = toPosix(relative(worktreePath, directory));
      const repository = await readLocation({
        workspaceRoot: worktreePath,
        absolutePath: directory,
        path,
        parentPath: null,
        kind: path ? "repository" : "workspace",
      });
      if (!repository) throw new Error(`Git could not check ${directory}.`);
      yield repository;
    }
    for (const entry of entries) {
      if (entry.name !== ".git" && entry.isDirectory()) {
        pending.push(join(directory, entry.name));
      }
    }
  }
}

async function readLocation(
  input: Pick<RepositoryLocation, "path" | "absolutePath" | "parentPath" | "kind"> & {
    workspaceRoot: string;
  },
): Promise<RepositoryLocation | null> {
  const { workspaceRoot, ...location } = input;
  const gitDir = await readGitDir(input.absolutePath);
  // A registered submodule that was never checked out has no `.git` and nothing to show.
  if (!gitDir) return null;
  const commonDir = (await readOptional(join(gitDir, "commondir"))).trim();
  return {
    ...location,
    name: basename(input.path || workspaceRoot),
    gitDir,
    commonDir: commonDir ? resolve(gitDir, commonDir) : gitDir,
  };
}

export async function readGitDir(repositoryRoot: string): Promise<string | null> {
  const dotGit = join(repositoryRoot, ".git");
  const stats = await lstat(dotGit).catch(() => null);
  if (!stats) return null;
  if (!stats.isFile()) return dotGit;
  const target = /^gitdir: (.+)$/m.exec(await readOptional(dotGit))?.[1]?.trim();
  if (!target) return null;
  const gitDir = isAbsolute(target) ? target : resolve(repositoryRoot, target);
  return (await exists(gitDir)) ? gitDir : null;
}

async function readOptional(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

async function readChangeTime(path: string): Promise<number> {
  const stats = await stat(path).catch(() => null);
  return stats?.mtimeMs ?? 0;
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}
