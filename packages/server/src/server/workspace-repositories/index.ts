import { sep } from "node:path";
import type { Logger } from "pino";
import type { WorkspaceRepository } from "@getpaseo/protocol/messages";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import { READ_ONLY_GIT_ENV } from "../checkout-git-utils.js";
import {
  discoverRepositories,
  readRepositoryHead,
  type RepositoryHead,
  type RepositoryLocation,
} from "./discovery.js";

/** New repositories under an unwatched directory show up after this long. */
const DISCOVERY_TTL_MS = 5 * 60_000;
/** How long a reading stands for a repository whose file edits nobody reports. */
const UNWATCHED_CHANGES_TTL_MS = 60_000;
/** The watch, and the readings it keeps valid, outlive the last request by this long. */
const RELEASE_DELAY_MS = 5 * 60_000;

export type RepositoryChanges = NonNullable<WorkspaceRepository["changes"]>;

export interface WorkingTreePathWatch {
  /** Whether an edit to this path is reported. False under a directory the root ignores. */
  watches(path: string): boolean;
  unsubscribe(): void;
}

export interface WorkspaceRepositoriesOptions {
  runGitCommand: RunGitCommand;
  /** Reports edited paths below `cwd`, or null when any of them may have changed. */
  watchPaths(
    cwd: string,
    onChange: (paths: readonly string[] | null) => void,
  ): Promise<WorkingTreePathWatch>;
  now(): number;
  logger: Logger;
}

interface Reading {
  changes: RepositoryChanges;
  fingerprint: string;
  readAtMs: number;
}

interface TrackedWorkspace {
  cwd: string;
  locations: Promise<RepositoryLocation[]> | null;
  discoveredAtMs: number;
  watch: Promise<WorkingTreePathWatch | null> | null;
  readings: Map<string, Reading>;
  pendingReads: Map<string, Promise<RepositoryChanges | null>>;
  releaseTimer: NodeJS.Timeout | undefined;
}

/**
 * Lists a workspace's own repository and the ones nested in it. Paths and branches come from the
 * file system alone. Whether a repository has changes takes a Git process, so that answer is kept
 * per repository and read again only after something in that repository moved.
 */
export class WorkspaceRepositories {
  private readonly workspaces = new Map<string, TrackedWorkspace>();

  constructor(private readonly options: WorkspaceRepositoriesOptions) {}

  async list(cwd: string, input: { includeChanges: boolean }): Promise<WorkspaceRepository[]> {
    const workspace = this.track(cwd);
    // Subscribe before reading, so an edit made during the read marks it out of date.
    const watch = input.includeChanges ? await this.watch(workspace) : null;
    const locations = await this.locate(workspace);
    const heads = await Promise.all(locations.map(readRepositoryHead));
    return Promise.all(
      locations.map(async (location, index) => {
        const head = heads[index]!;
        const children = locations.filter(
          (candidate) => candidate !== location && candidate.parentPath === (location.path || null),
        );
        return {
          path: location.path,
          name: location.name,
          parentPath: location.parentPath,
          kind: location.kind,
          branch: head.branch,
          isDefaultBranch: head.isDefaultBranch,
          changes: input.includeChanges
            ? await this.readChanges({
                workspace,
                watch,
                location,
                head,
                children,
                // A commit in a submodule changes the parent's record of it.
                fingerprint: [
                  head.fingerprint,
                  ...children.map((child) => heads[locations.indexOf(child)]!.fingerprint),
                ].join("|"),
              })
            : null,
        };
      }),
    );
  }

  dispose(): void {
    for (const workspace of this.workspaces.values()) this.release(workspace);
  }

  private track(cwd: string): TrackedWorkspace {
    let workspace = this.workspaces.get(cwd);
    if (!workspace) {
      workspace = {
        cwd,
        locations: null,
        discoveredAtMs: 0,
        watch: null,
        readings: new Map(),
        pendingReads: new Map(),
        releaseTimer: undefined,
      };
      this.workspaces.set(cwd, workspace);
    }
    clearTimeout(workspace.releaseTimer);
    const tracked = workspace;
    workspace.releaseTimer = setTimeout(() => this.release(tracked), RELEASE_DELAY_MS);
    workspace.releaseTimer.unref();
    return workspace;
  }

  private release(workspace: TrackedWorkspace): void {
    clearTimeout(workspace.releaseTimer);
    this.workspaces.delete(workspace.cwd);
    void workspace.watch?.then((watch) => watch?.unsubscribe());
  }

  private locate(workspace: TrackedWorkspace): Promise<RepositoryLocation[]> {
    const nowMs = this.options.now();
    if (!workspace.locations || nowMs - workspace.discoveredAtMs > DISCOVERY_TTL_MS) {
      workspace.discoveredAtMs = nowMs;
      workspace.locations = discoverRepositories(workspace.cwd);
    }
    return workspace.locations;
  }

  private watch(workspace: TrackedWorkspace): Promise<WorkingTreePathWatch | null> {
    workspace.watch ??= this.options
      .watchPaths(workspace.cwd, (paths) => this.markChanged(workspace, paths))
      .catch((error) => {
        this.options.logger.debug(
          { err: error, cwd: workspace.cwd },
          "Nested repositories are not watched; their changes are re-read on a timer",
        );
        return null;
      });
    return workspace.watch;
  }

  private markChanged(workspace: TrackedWorkspace, paths: readonly string[] | null): void {
    if (paths === null) {
      workspace.locations = null;
      workspace.readings.clear();
      return;
    }
    for (const path of paths) {
      const inside = path.startsWith(workspace.cwd + sep)
        ? path.slice(workspace.cwd.length + 1).split(sep)
        : null;
      if (!inside) {
        // Outside the workspace directory: only the repository that holds it can see this file.
        workspace.readings.delete("");
        continue;
      }
      if (inside.at(-1) === ".git" || inside.at(-1) === ".gitmodules") workspace.locations = null;
      // The deepest repository above the path owns it.
      let owner = inside.join("/");
      while (owner && !workspace.readings.has(owner)) {
        owner = owner.slice(0, Math.max(0, owner.lastIndexOf("/")));
      }
      workspace.readings.delete(owner);
    }
  }

  private async readChanges(input: {
    workspace: TrackedWorkspace;
    watch: WorkingTreePathWatch | null;
    location: RepositoryLocation;
    head: RepositoryHead;
    children: RepositoryLocation[];
    fingerprint: string;
  }): Promise<RepositoryChanges | null> {
    const { workspace, watch, location, fingerprint } = input;
    const reading = workspace.readings.get(location.path);
    if (reading?.fingerprint === fingerprint) {
      const watched = watch?.watches(location.absolutePath) ?? false;
      if (watched || this.options.now() - reading.readAtMs < UNWATCHED_CHANGES_TTL_MS) {
        return reading.changes;
      }
    }
    const pending = workspace.pendingReads.get(location.path);
    if (pending) return pending;

    const placeholder: Reading = {
      changes: { uncommitted: false, commitsAhead: 0 },
      fingerprint,
      readAtMs: this.options.now(),
    };
    // An edit during the read deletes this entry, so the answer is returned but not kept.
    workspace.readings.set(location.path, placeholder);
    const read = this.runGit(input)
      .then((changes) => {
        placeholder.changes = changes;
        return changes;
      })
      .catch((error) => {
        if (workspace.readings.get(location.path) === placeholder) {
          workspace.readings.delete(location.path);
        }
        this.options.logger.debug(
          { err: error, cwd: location.absolutePath },
          "Failed to read a nested repository's changes",
        );
        return null;
      })
      .finally(() => workspace.pendingReads.delete(location.path));
    workspace.pendingReads.set(location.path, read);
    return read;
  }

  private async runGit(input: {
    location: RepositoryLocation;
    head: RepositoryHead;
    children: RepositoryLocation[];
  }): Promise<RepositoryChanges> {
    const { location, head, children } = input;
    const options = { cwd: location.absolutePath, envOverlay: READ_ONLY_GIT_ENV, timeout: 15_000 };
    // Only a branch of its own counts. Submodules left on the default branch often sit ahead of a
    // stale origin ref, by hundreds of commits nobody made in this workspace.
    const comparesWithDefault = head.branch !== null && !head.isDefaultBranch && head.defaultRef;
    const [status, ahead] = await Promise.all([
      // `dirty` keeps Git from starting a status process in every submodule: each has its own row.
      this.options.runGitCommand(
        ["status", "--porcelain=v2", "-z", "--ignore-submodules=dirty"],
        options,
      ),
      comparesWithDefault
        ? this.options.runGitCommand(
            ["rev-list", "--count", `${head.defaultRef}..HEAD`, "--"],
            options,
          )
        : null,
    ]);
    // An unregistered clone is an untracked directory to its parent.
    const nestedEntries = new Set(
      children.map((child) => {
        const relative = location.path ? child.path.slice(location.path.length + 1) : child.path;
        return `? ${relative}/`;
      }),
    );
    return {
      uncommitted: status.stdout
        .split("\0")
        .some((entry) => entry !== "" && !nestedEntries.has(entry)),
      commitsAhead: ahead ? Number(ahead.stdout.trim()) : 0,
    };
  }
}
