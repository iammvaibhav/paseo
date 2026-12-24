import { access, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import { runGitCommand } from "../../../utils/run-git-command.js";
import {
  findWorktreeLosses,
  LOSS_CHECK_GIT_ENV,
  type RepositoryLoss,
} from "../../workspace-repositories/losses.js";

const MAX_UNTRACKED_FILES_TO_COUNT = 500;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function parseShortstat(text: string): { additions: number; deletions: number } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { additions: 0, deletions: 0 };
  }
  const addMatch = trimmed.match(/(\d+)\s+insertion/);
  const delMatch = trimmed.match(/(\d+)\s+deletion/);
  return {
    additions: addMatch ? Number.parseInt(addMatch[1]!, 10) : 0,
    deletions: delMatch ? Number.parseInt(delMatch[1]!, 10) : 0,
  };
}

async function countUntrackedLines(
  worktreePath: string,
  untrackedFiles: readonly string[],
): Promise<number> {
  let additions = 0;
  for (const relativePath of untrackedFiles.slice(0, MAX_UNTRACKED_FILES_TO_COUNT)) {
    const absolutePath = resolve(worktreePath, relativePath);
    try {
      const metadata = await stat(absolutePath);
      if (!metadata.isFile() || metadata.size === 0 || metadata.size > MAX_UNTRACKED_FILE_BYTES) {
        continue;
      }
      const buffer = await readFile(absolutePath);
      if (buffer.includes(0)) {
        continue;
      }
      const normalized = buffer.toString("utf-8").replace(/\r\n/g, "\n");
      if (normalized.length === 0) {
        continue;
      }
      const lineCount = normalized.split("\n").length;
      additions += normalized.endsWith("\n") ? lineCount - 1 : lineCount;
    } catch {
      // Skip unreadable or vanished files; the file is still counted in `files`.
    }
  }
  return additions;
}

async function computeTrackedShortstat(
  worktreePath: string,
): Promise<{ additions: number; deletions: number }> {
  try {
    const { stdout } = await runGitCommand(
      ["diff", "--shortstat", "--ignore-submodules=all", "HEAD"],
      {
        cwd: worktreePath,
        envOverlay: LOSS_CHECK_GIT_ENV,
      },
    );
    return parseShortstat(stdout);
  } catch {
    // Unborn HEAD or missing revision: sum staged and unstaged diffs best-effort.
    const [staged, unstaged] = await Promise.all([
      runGitCommand(["diff", "--cached", "--shortstat", "--ignore-submodules=all"], {
        cwd: worktreePath,
        envOverlay: LOSS_CHECK_GIT_ENV,
      }).catch(() => ({ stdout: "" })),
      runGitCommand(["diff", "--shortstat", "--ignore-submodules=all"], {
        cwd: worktreePath,
        envOverlay: LOSS_CHECK_GIT_ENV,
      }).catch(() => ({ stdout: "" })),
    ]);
    const a = parseShortstat(staged.stdout);
    const b = parseShortstat(unstaged.stdout);
    return {
      additions: a.additions + b.additions,
      deletions: a.deletions + b.deletions,
    };
  }
}

async function describeUncommittedFiles(loss: RepositoryLoss): Promise<WorkspaceArchiveWarning> {
  const [tracked, untrackedAdditions] = await Promise.all([
    computeTrackedShortstat(loss.absolutePath),
    countUntrackedLines(loss.absolutePath, loss.untrackedFiles),
  ]);
  const { files, path } = loss;
  const rootMessage =
    files === 1
      ? "1 file has uncommitted changes that will be deleted."
      : `${files} files have uncommitted changes that will be deleted.`;
  return {
    code: "worktree.uncommitted_changes",
    params: {
      files,
      additions: tracked.additions + untrackedAdditions,
      deletions: tracked.deletions,
      ...(path ? { repository: path } : {}),
    },
    message: path
      ? `${files} uncommitted ${files === 1 ? "file" : "files"} in ${path} will be deleted.`
      : rootMessage,
  };
}

async function describeLoss(loss: RepositoryLoss): Promise<WorkspaceArchiveWarning[]> {
  const { path, commits, stashes } = loss;
  const repository = path || "the worktree";
  const params: Record<string, string> = path ? { repository: path } : {};
  const warnings: WorkspaceArchiveWarning[] = [];
  if (loss.isNestedWorktree) {
    warnings.push({
      code: "worktree.nested_worktree",
      params,
      message: `The Git worktree at ${repository} will be deleted.`,
    });
  }
  if (loss.files > 0) {
    warnings.push(await describeUncommittedFiles(loss));
  }
  if (commits > 0) {
    warnings.push({
      code: "worktree.unpushed_commits",
      params: { commits, ...params },
      message:
        commits === 1
          ? `1 commit in ${repository} is on no remote and will be deleted.`
          : `${commits} commits in ${repository} are on no remote and will be deleted.`,
    });
  }
  if (stashes > 0) {
    warnings.push({
      code: "worktree.stashes",
      params: { stashes, ...params },
      message: `${stashes} ${stashes === 1 ? "stash" : "stashes"} in ${repository} will be deleted.`,
    });
  }
  return warnings;
}

/** What deleting the worktree would lose, one warning per repository and kind of work. */
export async function inspectWorktreeLosses(
  worktreePath: string,
  options?: { signal?: AbortSignal },
): Promise<WorkspaceArchiveWarning[]> {
  if (options?.signal?.aborted) {
    return [];
  }
  if (!(await pathExists(worktreePath))) {
    return [];
  }
  const losses = await findWorktreeLosses(worktreePath);
  if (options?.signal?.aborted) {
    return [];
  }
  return (await Promise.all(losses.map(describeLoss))).flat();
}
