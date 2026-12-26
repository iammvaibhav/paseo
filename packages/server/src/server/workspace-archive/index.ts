import { resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import { createRealpathAwarePathMatcher, isRealpathInsideRoot } from "../../utils/path.js";
import { runWithGitCommandPriority } from "../../utils/run-git-command.js";
import {
  archiveWorkspaceContents,
  formatBaseWorkspaceArchiveRefusal,
  WorkspaceArchiveCanceledError,
  type ActiveWorkspaceRef,
  type ArchiveActorOptions,
  type ArchiveDependencies,
  type ArchiveScope,
} from "../workspace-archive-service.js";
import type { UntrustedWorkspaceSource } from "../workspace-automation-gate.js";
import type { DaemonCaller } from "../authorization/index.js";
import {
  backingKeyForPath,
  createBackingFromDescriptor,
  isBackingUnreferenced,
  resolveBackingDescriptorByPath,
  resolveKnownWorkspaceBackingPath,
  resolveWorkspaceBackingDescriptor,
  type WorkspaceBacking,
  type WorkspaceBackingDisposeOptions,
  type WorkspaceBackingDisposeResult,
  type WorkspaceBackingPrepareDisposalOptions,
  type WorkspaceBackingPrepareDisposalResult,
} from "./internal/backing.js";
import {
  createBackingDisposalCheck,
  createRunningAgentsCheck,
  formatArchiveWarningsSummary,
  runArchiveChecks,
  type WorkspaceArchiveCheck,
  type WorkspaceArchiveCheckTarget,
} from "./internal/checks.js";

export type {
  WorkspaceArchiveCheck,
  WorkspaceArchiveCheckTarget,
  WorkspaceBacking,
  WorkspaceBackingDisposeOptions,
  WorkspaceBackingDisposeResult,
  WorkspaceBackingPrepareDisposalOptions,
  WorkspaceBackingPrepareDisposalResult,
};
export { formatArchiveWarningsSummary };

export interface WorkspaceArchiveInspectEntry {
  workspaceId: string;
  warnings: WorkspaceArchiveWarning[];
  error: string | null;
}

export interface ArchivedWorkspaceResult {
  status: "archived";
  archivedAt: string;
  archivedAgentIds: string[];
  archivedWorkspaceIds: string[];
  removedDirectory: boolean;
  // The path and reason when post-archive disposal failed.
  directoryLeftBehind?: { path: string; reason: string };
}

export interface BlockedWorkspaceArchiveResult {
  status: "blocked";
  warnings: WorkspaceArchiveWarning[];
}

export type WorkspaceArchiveRunResult = ArchivedWorkspaceResult | BlockedWorkspaceArchiveResult;

export interface WorkspaceArchiveRequest {
  scope: ArchiveScope;
  force?: boolean;
  requestId: string;
  actorAgentId?: string;
  caller?: DaemonCaller;
  // Aborting cancels the archive at its next checkpoint. Removing the backing directory is the
  // point of no return: once it starts the archive completes.
  signal?: AbortSignal;
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
  // Clients without workspace_archive_warnings skip built-in checks and rely on non-forced backing.dispose.
  skipBuiltInChecks?: boolean;
  /** The project this workspace is deleted with. Only then may its base workspace be archived. */
  deletedProjectId?: string;
}

export interface WorkspaceArchiveOptions {
  /** Check sources beyond the built-in ones, such as plugin `workspace.archive.before` hooks. */
  extraChecks?: readonly WorkspaceArchiveCheck[];
}

export interface WorkspaceArchiveSetRequest {
  /** The project that is deleted, and the active workspaces it has. */
  projectId: string;
  workspaces: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  force?: boolean;
  requestId: string;
}

export interface WorkspaceArchiveLeftBehind {
  workspaceId: string;
  path: string;
  reason: string;
}

export type WorkspaceArchiveSetResult =
  | {
      status: "archived";
      archivedWorkspaceIds: string[];
    }
  | {
      status: "blocked";
      archivedWorkspaceIds: string[];
      blocked: Array<{ workspaceId: string; warnings: WorkspaceArchiveWarning[] }>;
    }
  | {
      status: "directory_left_behind";
      archivedWorkspaceIds: string[];
      leftBehind: WorkspaceArchiveLeftBehind;
    }
  | {
      status: "failed";
      archivedWorkspaceIds: string[];
      error: unknown;
    };

export interface WorkspaceArchive {
  inspect(
    workspaceIds: readonly string[],
    options?: { actorAgentId?: string; signal?: AbortSignal },
  ): Promise<WorkspaceArchiveInspectEntry[]>;
  archive(request: WorkspaceArchiveRequest): Promise<WorkspaceArchiveRunResult>;
  /**
   * Archives a project's workspaces before the project is deleted. Everything that can refuse is
   * asked first, so a refusal leaves all of them as they were.
   */
  archiveSet(request: WorkspaceArchiveSetRequest): Promise<WorkspaceArchiveSetResult>;
}

export type WorkspaceArchiveFactory = (dependencies: ArchiveDependencies) => WorkspaceArchive;

interface ResolvedArchiveTarget {
  backing: WorkspaceBacking | null;
  /** The backing is the deleted project's own folder, or contains it, so it stays on disk. */
  holdsProjectRoot: boolean;
  teardownTargets: Array<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: string[];
  setupWorkspaceIds: string[];
  workspaceIds: string[];
  activeWorkspaces: ActiveWorkspaceRef[];
}

export async function resolveWorkspaceBackingKey(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<string> {
  const knownPath = resolveKnownWorkspaceBackingPath(workspace, dependencies.paseoHome);
  if (knownPath !== null) {
    return backingKeyForPath(knownPath);
  }
  const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
  return backingKeyForPath(descriptor.path);
}

export async function resolveWorkspaceBackingDirectoryPath(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<string> {
  const knownPath = resolveKnownWorkspaceBackingPath(workspace, dependencies.paseoHome);
  if (knownPath !== null) {
    return knownPath;
  }
  return (await resolveWorkspaceBackingDescriptor(workspace, dependencies)).path;
}

function pathSegmentDepth(directoryPath: string): number {
  const normalized = resolve(directoryPath).replace(/[\\/]+$/g, "");
  return normalized.split(/[\\/]+/).filter(Boolean).length;
}

/** Archive deeper paths first so nested workspaces archive before any enclosing backing. */
export function orderWorkspacesDeepestPathFirst<T extends { cwd: string }>(
  workspaces: readonly T[],
): T[] {
  return [...workspaces].sort((left, right) => {
    const depthDiff = pathSegmentDepth(right.cwd) - pathSegmentDepth(left.cwd);
    if (depthDiff !== 0) {
      return depthDiff;
    }
    return resolve(right.cwd).length - resolve(left.cwd).length;
  });
}

/** The message for a project that is kept because one of its folders could not be deleted. */
export function formatProjectKeptMessage(
  result: Extract<WorkspaceArchiveSetResult, { status: "directory_left_behind" }>,
): string {
  const { workspaceId, path, reason } = result.leftBehind;
  const others = result.archivedWorkspaceIds.filter((id) => id !== workspaceId).length;
  const alreadyArchived =
    others > 0
      ? ` ${others} other ${others === 1 ? "workspace was" : "workspaces were"} already archived.`
      : "";
  return `Couldn't delete ${path}: ${reason}. The project was kept.${alreadyArchived}`;
}

export function createWorkspaceArchive(
  dependencies: ArchiveDependencies,
  options: WorkspaceArchiveOptions = {},
): WorkspaceArchive {
  const extraChecks = options.extraChecks ?? [];

  async function inspect(
    workspaceIds: readonly string[],
    inspectOptions?: { actorAgentId?: string; signal?: AbortSignal; deletedProjectId?: string },
  ): Promise<WorkspaceArchiveInspectEntry[]> {
    const signal = inspectOptions?.signal ?? new AbortController().signal;
    const queuedRecoveryIds = new Set<string>();
    const waitForPendingRecovery = dependencies.workspaceArchiveOperations?.waitForPendingRecovery;
    if (waitForPendingRecovery) {
      const states = await Promise.all(
        workspaceIds.map(async (workspaceId) => ({
          workspaceId,
          state: await waitForPendingRecovery.call(
            dependencies.workspaceArchiveOperations,
            workspaceId,
          ),
        })),
      );
      for (const { workspaceId, state } of states) {
        if (state === "queued") {
          queuedRecoveryIds.add(workspaceId);
        }
      }
    }
    const activeWorkspaces = await dependencies.listActiveWorkspaces();
    const activeById = new Map(activeWorkspaces.map((w) => [w.workspaceId, w]));
    const inspectedSet = new Set(workspaceIds);
    // A deleted project's folder stays, and its base workspace is only ever archived with it.
    const keptRoots = ((await dependencies.projectRegistry?.list()) ?? [])
      .filter(
        (project) =>
          !project.archivedAt &&
          (project.projectId === inspectOptions?.deletedProjectId ||
            (project.baseWorkspaceId !== null && inspectedSet.has(project.baseWorkspaceId))),
      )
      .map((project) => project.rootPath);
    const disposalCache = new Map<string, Promise<WorkspaceArchiveWarning[]>>();
    const checks: WorkspaceArchiveCheck[] = [
      createRunningAgentsCheck(dependencies.agentManager),
      createBackingDisposalCheck({ inspectDisposalCache: disposalCache }),
      ...extraChecks,
    ];

    return Promise.all(
      workspaceIds.map(async (workspaceId): Promise<WorkspaceArchiveInspectEntry> => {
        const persisted = await dependencies.getWorkspace?.(workspaceId);
        const activeRecord = activeById.get(workspaceId);
        if (!persisted && !activeRecord) {
          return {
            workspaceId,
            warnings: [],
            error: `Workspace not found: ${workspaceId}`,
          };
        }
        if (persisted?.archivedAt && !activeRecord && !queuedRecoveryIds.has(workspaceId)) {
          return {
            workspaceId,
            warnings: [],
            error: "Workspace is already archived",
          };
        }
        const record = activeRecord ?? persisted!;
        const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
        const { backing } = createBackingFromDescriptor(descriptor, dependencies);
        const willDispose =
          backing.ownedByPaseo &&
          !keptRoots.some((root) => isRealpathInsideRoot(backing.path, root)) &&
          (await isBackingUnreferenced(activeWorkspaces, backing.path, inspectedSet, dependencies));
        const warnings = await runArchiveChecks(
          checks,
          {
            workspaceIds: [workspaceId],
            backing,
            willDispose,
            actorAgentId: inspectOptions?.actorAgentId,
          },
          { signal },
        );
        return { workspaceId, warnings, error: null };
      }),
    );
  }

  async function archive(request: WorkspaceArchiveRequest): Promise<WorkspaceArchiveRunResult> {
    return runWithGitCommandPriority("high", () => archiveWithPriority(request));
  }

  async function archiveWithPriority(
    request: WorkspaceArchiveRequest,
  ): Promise<WorkspaceArchiveRunResult> {
    const archivedAt = new Date().toISOString();
    const signal = request.signal ?? new AbortController().signal;
    const checkpoint = () => {
      if (signal.aborted) {
        throw new WorkspaceArchiveCanceledError(archivedAt);
      }
    };

    checkpoint();

    const runArchive = async (): Promise<WorkspaceArchiveRunResult> => {
      checkpoint();
      const target = await resolveArchiveTarget(
        dependencies,
        request.scope,
        request.deletedProjectId,
      );
      const targetWorkspaceIds = target.workspaceIds;

      // Run the safety check phase inside the lane and backing gate before any mutation.
      if (!request.force) {
        const willDispose =
          target.backing !== null &&
          target.backing.ownedByPaseo &&
          !target.holdsProjectRoot &&
          (await isBackingUnreferenced(
            target.activeWorkspaces,
            target.backing.path,
            new Set(targetWorkspaceIds),
            dependencies,
          ));
        const checks: WorkspaceArchiveCheck[] = [
          createRunningAgentsCheck(dependencies.agentManager),
          createBackingDisposalCheck(),
          ...extraChecks,
        ];
        const warnings = await runArchiveChecks(
          checks,
          {
            workspaceIds: targetWorkspaceIds,
            backing: target.backing,
            willDispose,
            actorAgentId: request.actorAgentId,
            caller: request.caller,
          },
          {
            signal,
            skipBuiltInChecks: request.skipBuiltInChecks,
          },
        );
        checkpoint();
        if (warnings.length > 0) {
          return { status: "blocked", warnings };
        }
      }

      await stopWorkspaceSetups(dependencies, target.setupWorkspaceIds, request.requestId);
      checkpoint();

      if (targetWorkspaceIds.length > 0) {
        dependencies.markWorkspaceArchiving(targetWorkspaceIds, archivedAt);
      }

      let removedDirectory = false;
      let directoryLeftBehind: { path: string; reason: string } | undefined;

      try {
        if (targetWorkspaceIds.length > 0) {
          await dependencies.emitWorkspaceUpdatesForWorkspaceIds(targetWorkspaceIds);
        }
        checkpoint();

        const actor: ArchiveActorOptions | undefined =
          request.actorAgentId || request.caller
            ? {
                ...(request.actorAgentId ? { actorAgentId: request.actorAgentId } : {}),
                ...(request.caller ? { caller: request.caller } : {}),
              }
            : undefined;
        const { archivedAgents, archivedWorkspaceIds } = await archiveTargetRecords(
          dependencies,
          targetWorkspaceIds,
          {
            requestId: request.requestId,
            checkpoint,
            archivedAt,
            actor,
          },
        );
        checkpoint();

        if (target.backing !== null && !target.holdsProjectRoot) {
          const removal = await disposeBackingAfterRecordArchive({
            backing: target.backing,
            dependencies,
            teardownTargets: target.teardownTargets,
            checkoutWorkspaceIds: target.checkoutWorkspaceIds,
            archivedWorkspaceIds,
            requestId: request.requestId,
            force: request.force ?? false,
            signal,
            checkpoint,
            caller: request.caller,
          });
          removedDirectory = removal.removedDirectory;
          directoryLeftBehind = removal.directoryLeftBehind;
        }

        return {
          status: "archived",
          archivedAt,
          archivedAgentIds: Array.from(archivedAgents),
          archivedWorkspaceIds,
          removedDirectory,
          ...(directoryLeftBehind ? { directoryLeftBehind } : {}),
        };
      } finally {
        if (targetWorkspaceIds.length > 0) {
          dependencies.clearWorkspaceArchiving(targetWorkspaceIds);
          await dependencies.emitWorkspaceUpdatesForWorkspaceIds(targetWorkspaceIds);
        }
      }
    };

    const backingKey = dependencies.workspaceArchiveOperations
      ? await resolveScopeBackingKey(dependencies, request.scope)
      : null;
    if (dependencies.workspaceArchiveOperations && backingKey) {
      if (dependencies.workspaceArchiveOperations.withBacking) {
        return dependencies.workspaceArchiveOperations.withBacking(backingKey, runArchive);
      }
      return dependencies.workspaceArchiveOperations.withCheckout(backingKey, runArchive);
    }
    return runArchive();
  }

  /** Why this workspace could not be archived, or its folder deleted, even with force. */
  async function findArchiveRefusal(
    workspaceId: string,
    {
      force,
      projectId,
      archivedTogether,
    }: { force: boolean; projectId: string; archivedTogether: ReadonlySet<string> },
  ): Promise<string | null> {
    if (dependencies.workspaceArchiveOperations?.hasConflictingArchive?.(workspaceId, force)) {
      return `Workspace ${workspaceId} is being archived already. Try again when that is done.`;
    }
    const target = await resolveArchiveTarget(
      dependencies,
      { kind: "workspace", workspaceId },
      projectId,
    );
    const { backing } = target;
    if (backing === null || target.holdsProjectRoot) return null;
    const staysInUse =
      backing.ownedByPaseo &&
      !(await isBackingUnreferenced(
        target.activeWorkspaces,
        backing.path,
        archivedTogether,
        dependencies,
      ));
    const reason = staysInUse ? null : await backing.findDisposalRefusal({ force });
    if (reason === null) return null;
    return `Couldn't delete ${backing.path}: ${reason}. To keep that folder, archive its workspace first.`;
  }

  async function archiveOneInSet(
    workspaceId: string,
    force: boolean,
    requestId: string,
    projectId: string,
  ): Promise<
    | { kind: "archived"; result: ArchivedWorkspaceResult }
    | { kind: "blocked"; warnings: WorkspaceArchiveWarning[] }
    | { kind: "canceled" }
  > {
    const runArchive = (signal?: AbortSignal) =>
      archive({
        scope: { kind: "workspace", workspaceId },
        force,
        requestId: `${requestId}:${workspaceId}`,
        signal,
        deletedProjectId: projectId,
      });
    const laneArchive = dependencies.workspaceArchiveOperations?.archive;
    if (laneArchive) {
      return laneArchive.call(
        dependencies.workspaceArchiveOperations,
        workspaceId,
        runArchive,
        force,
      );
    }
    const result = await runArchive();
    if (result.status === "blocked") {
      return { kind: "blocked", warnings: result.warnings };
    }
    return { kind: "archived", result };
  }

  async function archiveSet(
    request: WorkspaceArchiveSetRequest,
  ): Promise<WorkspaceArchiveSetResult> {
    const force = request.force === true;
    const { projectId } = request;
    const project = await findProject(dependencies, projectId);
    const isBase = (workspace: { workspaceId: string }) =>
      workspace.workspaceId === project?.baseWorkspaceId;
    const deepestFirst = orderWorkspacesDeepestPathFirst(request.workspaces);
    // Last, so a project that is kept after a failure still has its base workspace open.
    const ordered = [
      ...deepestFirst.filter((workspace) => !isBase(workspace)),
      ...deepestFirst.filter(isBase),
    ];
    const workspaceIds = ordered.map((workspace) => workspace.workspaceId);
    if (workspaceIds.length === 0) {
      return { status: "archived", archivedWorkspaceIds: [] };
    }

    const archivedTogether = new Set(workspaceIds);
    const refusals = await Promise.all(
      workspaceIds.map((workspaceId) =>
        findArchiveRefusal(workspaceId, { force, projectId, archivedTogether }),
      ),
    );
    // Workspaces that share a folder give the same reason.
    const reasons = [...new Set(refusals.filter((refusal) => refusal !== null))];
    if (reasons.length > 0) {
      return {
        status: "failed",
        archivedWorkspaceIds: [],
        error: new Error([...reasons, "Nothing was deleted."].join(" ")),
      };
    }

    if (!force) {
      const inspectEntries = await inspect(workspaceIds, { deletedProjectId: projectId });
      // Per-workspace inspect `error` entries (already-archived / not-found races) carry no
      // warnings and are safely skipped by the archive loop below.
      const blocked = inspectEntries
        .filter((entry) => entry.warnings.length > 0)
        .map((entry) => ({ workspaceId: entry.workspaceId, warnings: entry.warnings }));
      if (blocked.length > 0) {
        return { status: "blocked", archivedWorkspaceIds: [], blocked };
      }
    }

    const archivedWorkspaceIds: string[] = [];
    dependencies.markWorkspaceArchiving(workspaceIds, new Date().toISOString());
    try {
      await dependencies.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
      for (const workspace of ordered) {
        const outcome = await archiveOneInSet(
          workspace.workspaceId,
          force,
          request.requestId,
          projectId,
        );
        if (outcome.kind === "blocked") {
          return {
            status: "blocked",
            archivedWorkspaceIds,
            blocked: [{ workspaceId: workspace.workspaceId, warnings: outcome.warnings }],
          };
        }
        if (outcome.kind === "canceled") {
          return {
            status: "failed",
            archivedWorkspaceIds,
            error: new Error("Workspace archive was undone"),
          };
        }
        if (outcome.result.archivedWorkspaceIds.includes(workspace.workspaceId)) {
          archivedWorkspaceIds.push(workspace.workspaceId);
        } else {
          const latest = await dependencies.getWorkspace?.(workspace.workspaceId);
          if (latest && !latest.archivedAt) {
            return {
              status: "failed",
              archivedWorkspaceIds,
              error: new Error(`Failed to archive workspace ${workspace.workspaceId}`),
            };
          }
        }
        if (outcome.result.directoryLeftBehind) {
          return {
            status: "directory_left_behind",
            archivedWorkspaceIds,
            leftBehind: {
              workspaceId: workspace.workspaceId,
              path: outcome.result.directoryLeftBehind.path,
              reason: outcome.result.directoryLeftBehind.reason,
            },
          };
        }
      }
      return { status: "archived", archivedWorkspaceIds };
    } catch (error) {
      return { status: "failed", archivedWorkspaceIds, error };
    } finally {
      dependencies.clearWorkspaceArchiving(workspaceIds);
      await dependencies.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
    }
  }

  return { inspect, archive, archiveSet };
}

async function disposeBackingAfterRecordArchive(input: {
  backing: WorkspaceBacking;
  dependencies: ArchiveDependencies;
  teardownTargets: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: readonly string[];
  archivedWorkspaceIds: readonly string[];
  requestId: string;
  force: boolean;
  signal: AbortSignal;
  checkpoint: () => void;
  caller?: DaemonCaller;
}): Promise<{
  removedDirectory: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}> {
  const { backing, dependencies, requestId, force, signal, checkpoint } = input;

  const archivedWorkspaceIdSet = new Set(input.archivedWorkspaceIds);
  const prepared = await backing.prepareDisposal({
    teardownTargets: input.teardownTargets.filter((item) =>
      archivedWorkspaceIdSet.has(item.workspaceId),
    ),
    checkoutWorkspaceIds: input.checkoutWorkspaceIds,
    requestId,
    checkpoint,
    caller: input.caller,
  });
  if (prepared.status === "failed") {
    return { removedDirectory: false, directoryLeftBehind: prepared.directoryLeftBehind };
  }
  if (!backing.ownedByPaseo) {
    return { removedDirectory: false };
  }

  const remainingActive = await dependencies.listActiveWorkspaces();
  const unreferenced = await isBackingUnreferenced(
    remainingActive,
    backing.path,
    archivedWorkspaceIdSet,
    dependencies,
  );
  if (!unreferenced) {
    return { removedDirectory: false };
  }

  // Last chance to keep the directory. Teardown commands already ran, so a cancel here restores
  // a workspace whose teardown hooks fired; that beats deleting what the user asked to keep.
  checkpoint();
  const disposal = await backing.dispose({ force, signal, caller: input.caller });
  if (disposal.status === "disposed") {
    return { removedDirectory: true };
  }
  return {
    removedDirectory: false,
    directoryLeftBehind: { path: backing.path, reason: disposal.reason },
  };
}

async function resolveScopeBackingKey(
  dependencies: ArchiveDependencies,
  scope: ArchiveScope,
): Promise<string | null> {
  if (scope.kind === "workspace") {
    const record =
      (await dependencies.getWorkspace?.(scope.workspaceId)) ??
      (await dependencies.listActiveWorkspaces()).find(
        (workspace) => workspace.workspaceId === scope.workspaceId,
      );
    if (!record) {
      return null;
    }
    return resolveWorkspaceBackingKey(record, dependencies);
  }
  const descriptor = await resolveBackingDescriptorByPath(scope.targetPath, dependencies);
  return backingKeyForPath(descriptor.path);
}

async function listActiveWorkspacesOnBacking(
  activeWorkspaces: readonly ActiveWorkspaceRef[],
  backingPath: string,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<ActiveWorkspaceRef[]> {
  const matchesBackingDirectory = createRealpathAwarePathMatcher(backingPath);
  return (
    await Promise.all(
      activeWorkspaces.map(async (workspace) => {
        const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
        return matchesBackingDirectory(descriptor.path) ? workspace : null;
      }),
    )
  ).filter((workspace): workspace is ActiveWorkspaceRef => workspace !== null);
}

function firstUntrustedSource(
  primary: UntrustedWorkspaceSource | null,
  workspaces: readonly ActiveWorkspaceRef[],
): UntrustedWorkspaceSource | null {
  return (
    primary ??
    workspaces.find((workspace) => Boolean(workspace.untrustedSource))?.untrustedSource ??
    null
  );
}

async function findProject(dependencies: ArchiveDependencies, projectId: string) {
  const projects = (await dependencies.projectRegistry?.list()) ?? [];
  return projects.find((project) => project.projectId === projectId) ?? null;
}

/**
 * A deleted project's folder stays, also when Paseo made it: a worktree opened as a project of its
 * own is that project's main checkout.
 */
async function holdsDeletedProjectRoot(
  dependencies: ArchiveDependencies,
  deletedProjectId: string | undefined,
  backingPath: string,
): Promise<boolean> {
  if (!deletedProjectId) return false;
  const project = await findProject(dependencies, deletedProjectId);
  return project !== null && isRealpathInsideRoot(backingPath, project.rootPath);
}

// ADR 0001: an active project's base workspace stays open while the project is active. Deleting
// the project takes it along.
async function refuseBaseWorkspaceArchive(
  dependencies: ArchiveDependencies,
  workspaceId: string,
  deletedProjectId: string | undefined,
): Promise<void> {
  if (!dependencies.projectRegistry) return;
  const baseWorkspaceProject = (await dependencies.projectRegistry.list()).find(
    (project) =>
      !project.archivedAt &&
      project.baseWorkspaceId === workspaceId &&
      project.projectId !== deletedProjectId,
  );
  if (baseWorkspaceProject) {
    throw new Error(formatBaseWorkspaceArchiveRefusal(workspaceId, baseWorkspaceProject));
  }
}

async function resolveArchiveTarget(
  dependencies: ArchiveDependencies,
  scope: ArchiveScope,
  deletedProjectId?: string,
): Promise<ResolvedArchiveTarget> {
  const activeWorkspaces = await dependencies.listActiveWorkspaces();

  if (scope.kind === "workspace") {
    const workspaceId = scope.workspaceId;
    const record =
      (await dependencies.getWorkspace?.(workspaceId)) ??
      activeWorkspaces.find((workspace) => workspace.workspaceId === workspaceId);
    if (!record) {
      dependencies.sessionLogger?.warn(
        { workspaceId },
        "Workspace not found for archive-by-scope; skipping",
      );
      return {
        backing: null,
        holdsProjectRoot: false,
        teardownTargets: [],
        checkoutWorkspaceIds: [],
        setupWorkspaceIds: [],
        workspaceIds: [],
        activeWorkspaces,
      };
    }
    const isArchived = "archivedAt" in record && Boolean(record.archivedAt);
    if (!isArchived) {
      await refuseBaseWorkspaceArchive(dependencies, workspaceId, deletedProjectId);
    }
    const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
    const activeOnCheckout = await listActiveWorkspacesOnBacking(
      activeWorkspaces,
      descriptor.path,
      dependencies,
    );
    const checkoutWorkspaceIds = Array.from(
      new Set([
        ...(isArchived ? [] : [workspaceId]),
        ...activeOnCheckout.map((workspace) => workspace.workspaceId),
      ]),
    );
    const { backing } = createBackingFromDescriptor(
      {
        ...descriptor,
        untrustedSource: firstUntrustedSource(
          isArchived ? null : descriptor.untrustedSource,
          activeOnCheckout,
        ),
      },
      dependencies,
    );
    return {
      backing,
      holdsProjectRoot: await holdsDeletedProjectRoot(dependencies, deletedProjectId, backing.path),
      teardownTargets: isArchived ? [] : [{ workspaceId, cwd: record.cwd }],
      checkoutWorkspaceIds,
      setupWorkspaceIds: [workspaceId],
      workspaceIds: isArchived ? [] : [workspaceId],
      activeWorkspaces,
    };
  }

  const descriptor = await resolveBackingDescriptorByPath(scope.targetPath, dependencies);
  const matchesBackingDirectory = createRealpathAwarePathMatcher(descriptor.path);
  const targetWorkspaces = await listActiveWorkspacesOnBacking(
    activeWorkspaces,
    descriptor.path,
    dependencies,
  );
  const recordedId = await dependencies.findWorkspaceIdForCwd(descriptor.path);
  const recorded = recordedId ? await dependencies.getWorkspace?.(recordedId) : null;
  const record =
    targetWorkspaces.find((workspace) => workspace.kind === "worktree") ??
    (recorded && matchesBackingDirectory(recorded.worktreeRoot ?? recorded.cwd)
      ? recorded
      : null) ??
    targetWorkspaces[0];
  const resolvedDescriptor = record
    ? await resolveWorkspaceBackingDescriptor(record, dependencies)
    : descriptor;
  const { backing } = createBackingFromDescriptor(
    {
      ...resolvedDescriptor,
      untrustedSource: firstUntrustedSource(null, targetWorkspaces),
    },
    dependencies,
  );
  return {
    backing,
    holdsProjectRoot: false,
    teardownTargets: targetWorkspaces.map((workspace) => ({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
    })),
    checkoutWorkspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    setupWorkspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    workspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    activeWorkspaces,
  };
}

async function stopWorkspaceSetups(
  dependencies: ArchiveDependencies,
  workspaceIds: string[],
  requestId: string,
): Promise<void> {
  if (!dependencies.stopWorkspaceSetup) {
    return;
  }
  const results = await Promise.allSettled(
    workspaceIds.map((workspaceId) => dependencies.stopWorkspaceSetup!(workspaceId)),
  );
  for (const [index, result] of results.entries()) {
    if (result?.status === "rejected") {
      dependencies.sessionLogger?.warn(
        { err: result.reason, workspaceId: workspaceIds[index], requestId },
        "Failed to stop workspace setup during archive; continuing",
      );
    }
  }
}

async function archiveTargetRecords(
  dependencies: ArchiveDependencies,
  targetWorkspaceIds: string[],
  options: {
    requestId: string;
    checkpoint: () => void;
    archivedAt: string;
    actor?: ArchiveActorOptions;
  },
): Promise<{ archivedAgents: Set<string>; archivedWorkspaceIds: string[] }> {
  const archivedAgents = new Set<string>();
  const archivedWorkspaceIds: string[] = [];

  const results = await Promise.allSettled(
    targetWorkspaceIds.map(async (workspaceId) => {
      const contents = await archiveWorkspaceContents(
        dependencies,
        workspaceId,
        options.archivedAt,
        options.actor,
      );
      // Agents and terminals are down, the record is not: an abort here leaves the workspace
      // listed, and cancellation restores agents carrying this operation stamp.
      options.checkpoint();
      await dependencies.archiveWorkspaceRecord(workspaceId, options.archivedAt, options.actor);
      return { workspaceId, agents: contents };
    }),
  );

  for (const result of results) {
    if (result.status === "fulfilled") {
      archivedWorkspaceIds.push(result.value.workspaceId);
      for (const agentId of result.value.agents) {
        archivedAgents.add(agentId);
      }
    } else if (result.reason instanceof WorkspaceArchiveCanceledError) {
      throw result.reason;
    } else {
      dependencies.sessionLogger?.warn(
        { err: result.reason, requestId: options.requestId },
        "archiveByScope workspace teardown failed; continuing",
      );
    }
  }

  return { archivedAgents, archivedWorkspaceIds };
}
