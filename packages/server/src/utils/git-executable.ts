import { access, constants, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * Where `git` lives on a given PATH, so the daemon spawns it by absolute path.
 *
 * Paseo always hands spawned processes their own env. With an explicit env, libuv on macOS
 * searches that env's PATH itself, with one `posix_spawn` per PATH entry until one execs, and
 * every miss is a short-lived process. On the MacBook the daemon's PATH has 40 entries with
 * `/usr/bin/git` at index 21, so each git command created 21 throwaway "Paseo Helper (Plugin)"
 * processes before git ran: about 3,000 a minute at the daemon's idle git rate.
 *
 * The lookup is re-run after RESOLVE_TTL_MS so a git installed earlier on PATH is picked up,
 * and dropped as soon as spawning the cached path fails.
 */
const RESOLVE_TTL_MS = 5 * 60_000;
const MAX_CACHED_PATHS = 16;

interface ResolvedGit {
  executable: Promise<string>;
  resolvedAt: number;
}

const resolvedByPath = new Map<string, ResolvedGit>();

/** The absolute `git` on `pathValue`, or `"git"` when the search must stay with the OS. */
export function resolveGitExecutable(
  pathValue: string | undefined,
  now = Date.now(),
): Promise<string> {
  if (process.platform === "win32" || !pathValue) return Promise.resolve("git");
  const cached = resolvedByPath.get(pathValue);
  if (cached && now - cached.resolvedAt < RESOLVE_TTL_MS) return cached.executable;
  if (!cached && resolvedByPath.size >= MAX_CACHED_PATHS) {
    resolvedByPath.clear();
  }
  const executable = searchPath(pathValue);
  resolvedByPath.set(pathValue, { executable, resolvedAt: now });
  return executable;
}

/** Forget every cached location; called when spawning a cached path fails. */
export function forgetGitExecutable(): void {
  resolvedByPath.clear();
}

async function searchPath(pathValue: string): Promise<string> {
  for (const directory of pathValue.split(delimiter)) {
    // An empty or relative entry means "relative to the child's cwd", which only the OS can
    // apply; leave the whole search to it rather than skip that entry.
    if (!directory || !isAbsolute(directory)) return "git";
    const candidate = join(directory, "git");
    if (await isExecutableFile(candidate)) return candidate;
  }
  return "git";
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
