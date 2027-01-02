import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginLifecycle } from "./plugins/lifecycle/index.js";
import type { PluginWorktreeManagerRuntime } from "./plugins/runtime.js";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import type { WorkspaceGitService } from "./workspace-git-service.js";
import { getRealpathAwareRelativePath } from "../utils/path.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";
import type { WorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import {
  createWorktreeCore,
  type CreateWorktreeCoreDeps,
  type CreateWorktreeCoreInput,
} from "./worktree-core.js";
import {
  mapWorkspaceRelativeCwdToWorktree,
  rollbackCreatedPaseoWorktree,
  seedPaseoConfigFile,
  validateBranchSlug,
  type WorktreeConfig,
} from "../utils/worktree.js";
import { getCurrentBranch, localBranchExists, renameCurrentBranch } from "../utils/checkout-git.js";
import {
  markPaseoWorktreeFirstAgentBranchAutoNameAttempted,
  readPaseoWorktreeMetadata,
  writePaseoWorktreeFirstAgentBranchAutoNameMetadata,
} from "../utils/worktree-metadata.js";
import type { WorktreeCreationIntent } from "./resolve-worktree-creation-intent.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import { buildAgentBranchNameSeed } from "./agent/prompt-attachments.js";
import type { FirstAgentContext } from "@getpaseo/protocol/messages";
import { runGitCommand, runWithGitCommandPriority } from "../utils/run-git-command.js";
import { createPhaseTimer } from "../utils/phase-timer.js";

export interface FirstAgentSelection {
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
}

export interface CreatePaseoWorktreeInput extends CreateWorktreeCoreInput {
  firstAgentSelection?: FirstAgentSelection;
  workspaceId?: string;
  projectId?: string;
  title?: string;
  metadata?: Record<string, JsonValue>;
  background?: boolean;
  callerWorkspaceId?: string;
}

export interface CreatePaseoWorktreeTiming {
  planCwdMs: number;
  coreMs: number;
  provisionMs: number;
  /**
   * Milliseconds per sub-phase, keyed `core.*` (repo root, intent, warm claim
   * phases or cold fetch/create) and `provision.*` (directory check, config
   * seed, project resolution, registry persist + listener notify).
   */
  phases: Record<string, number>;
}

export interface CreatePaseoWorktreeResult {
  worktree: WorktreeConfig;
  intent: WorktreeCreationIntent;
  workspace: PersistedWorkspaceRecord;
  repoRoot: string;
  created: boolean;
  /** Set when a warm-pool tree already ran this workspace's worktree.setup; skip running it again. */
  setupPrepared?: true;
  timing: CreatePaseoWorktreeTiming;
}

export type CreatePaseoWorktreeFn = (
  input: CreatePaseoWorktreeInput,
) => Promise<CreatePaseoWorktreeResult>;

export interface AttemptFirstAgentBranchAutoNameResult {
  attempted: boolean;
  renamed: boolean;
  branchName: string | null;
}

export interface CreatePaseoWorktreeDeps extends CreateWorktreeCoreDeps {
  lifecycle?: Pick<PluginLifecycle, "wait" | "before">;
  worktreeManagers?: Pick<
    PluginWorktreeManagerRuntime,
    "hasWorktreeManager" | "createWorktree" | "removeWorktree"
  >;
  workspaceGitService: WorkspaceGitService;
  workspaceProvisioning: Pick<WorkspaceProvisioningService, "createWorkspaceForWorktree">;
}

export async function createPaseoWorktree(
  input: CreatePaseoWorktreeInput,
  deps: CreatePaseoWorktreeDeps,
): Promise<CreatePaseoWorktreeResult> {
  return runWithGitCommandPriority("high", () => createPaseoWorktreeWithPriority(input, deps));
}

async function createPaseoWorktreeWithPriority(
  input: CreatePaseoWorktreeInput,
  deps: CreatePaseoWorktreeDeps,
): Promise<CreatePaseoWorktreeResult> {
  const planStartedAt = Date.now();
  const workspaceCwdPlan = await planWorkspaceCwdForWorktree(input.cwd, deps.workspaceGitService);
  const coreStartedAt = Date.now();
  const createdWorktree = await createWorktreeCore(input, deps);
  const provisionStartedAt = Date.now();
  const provisionTimer = createPhaseTimer();
  try {
    if (createdWorktree.created) {
      await deps.lifecycle?.wait(
        "worktree.create.after",
        {
          worktree: {
            path: createdWorktree.worktree.worktreePath,
            branch: createdWorktree.worktree.branchName,
            sourceCheckout: workspaceCwdPlan.sourceCheckout,
            untrusted: Boolean(createdWorktree.untrustedSource),
          },
        },
        input.caller,
      );
    }
    await maybeMarkFirstAgentBranchAutoNameEligible({ createdWorktree, input });
    const workspaceCwd = mapWorkspaceRelativeCwdToWorktree({
      relativeWorkspaceCwd: workspaceCwdPlan.relativeWorkspaceCwd,
      targetWorktreePath: createdWorktree.worktree.worktreePath,
    });
    if (!(await isDirectory(workspaceCwd))) {
      throw new Error(`Selected project directory is missing from the worktree: ${workspaceCwd}`);
    }
    provisionTimer.mark("verifyDirMs");

    if (createdWorktree.created) {
      await seedPaseoConfigFile({
        sourceCwd: workspaceCwdPlan.inputCwd,
        targetCwd: workspaceCwd,
      });
    }
    provisionTimer.mark("seedConfigMs");
    const workspace = await deps.workspaceProvisioning.createWorkspaceForWorktree(
      {
        sourceCwd: workspaceCwdPlan.inputCwd,
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        repoRoot: createdWorktree.repoRoot,
        cwd: workspaceCwd,
        worktreeRoot: createdWorktree.worktree.worktreePath,
        branch: createdWorktree.worktree.branchName || null,
        baseBranch: createdWorktree.worktree.comparisonBaseRef,
        worktreeManagerPluginId: createdWorktree.worktree.worktreeManagerPluginId ?? null,
        title: input.title?.trim() || resolveFirstAgentPromptTitle(input.firstAgentContext),
        metadata: input.metadata,
        expectsInitialAgent: Boolean(input.firstAgentContext),
        background: input.background,
        callerWorkspaceId: input.callerWorkspaceId,
        untrustedSource: createdWorktree.untrustedSource,
        caller: input.caller,
      },
      { timer: provisionTimer },
    );

    deps.github.invalidate({ cwd: createdWorktree.worktree.worktreePath });
    provisionTimer.mark("invalidateMs");

    return {
      worktree: createdWorktree.worktree,
      intent: createdWorktree.intent,
      workspace,
      repoRoot: createdWorktree.repoRoot,
      created: createdWorktree.created,
      // The pool ran setup at the worktree root; a workspace rooted in a
      // subdirectory reads its own paseo.json, so its setup still has to run.
      ...(createdWorktree.setupPrepared && workspaceCwdPlan.relativeWorkspaceCwd === ""
        ? { setupPrepared: true as const }
        : {}),
      timing: {
        planCwdMs: coreStartedAt - planStartedAt,
        coreMs: provisionStartedAt - coreStartedAt,
        provisionMs: Date.now() - provisionStartedAt,
        phases: {
          ...Object.fromEntries(
            Object.entries(createdWorktree.timing).map(([name, ms]) => [`core.${name}`, ms]),
          ),
          ...Object.fromEntries(
            Object.entries(provisionTimer.phases).map(([name, ms]) => [`provision.${name}`, ms]),
          ),
        },
      },
    };
  } catch (error) {
    if (!createdWorktree.created) {
      throw error;
    }
    return rollbackCreatedPaseoWorktree(
      {
        cwd: createdWorktree.repoRoot,
        worktreePath: createdWorktree.worktree.worktreePath,
        teardownCwds: [],
        paseoHome: input.paseoHome,
        worktreesBaseRoot: input.worktreesRoot,
        worktreeManagers: deps.worktreeManagers,
        worktreeManagerPluginId: createdWorktree.worktree.worktreeManagerPluginId ?? null,
        removeReason: "rollback",
        untrusted: Boolean(createdWorktree.untrustedSource),
        caller: input.caller,
      },
      error,
    );
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function planWorkspaceCwdForWorktree(
  inputCwd: string,
  _workspaceGitService: Pick<WorkspaceGitService, "getCheckout">,
): Promise<{ inputCwd: string; relativeWorkspaceCwd: string; sourceCheckout: string }> {
  const normalizedInputCwd = resolve(inputCwd);
  const { stdout } = await runGitCommand(["rev-parse", "--show-toplevel"], {
    cwd: normalizedInputCwd,
    timeout: 5_000,
  });
  const sourceWorktreePath = stdout.trim() || normalizedInputCwd;
  const relativeWorkspaceCwd = getRealpathAwareRelativePath(sourceWorktreePath, normalizedInputCwd);
  if (relativeWorkspaceCwd === null) {
    throw new Error(`Workspace cwd is outside its source worktree: ${normalizedInputCwd}`);
  }
  return { inputCwd: normalizedInputCwd, relativeWorkspaceCwd, sourceCheckout: sourceWorktreePath };
}

export async function attemptFirstAgentBranchAutoName(options: {
  cwd: string;
  firstAgentContext: FirstAgentContext | undefined;
  generateBranchNameFromContext: (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => Promise<string | null>;
  getCurrentBranch?: typeof getCurrentBranch;
  renameCurrentBranch?: typeof renameCurrentBranch;
  localBranchExists?: typeof localBranchExists;
}): Promise<AttemptFirstAgentBranchAutoNameResult> {
  const firstAgentContext = options.firstAgentContext;
  if (!firstAgentContext || !buildAgentBranchNameSeed(firstAgentContext)) {
    return { attempted: false, renamed: false, branchName: null };
  }

  let metadata: Awaited<ReturnType<typeof readPaseoWorktreeMetadata>>;
  try {
    metadata = await readPaseoWorktreeMetadata(options.cwd);
  } catch {
    return { attempted: false, renamed: false, branchName: null };
  }
  if (
    !metadata ||
    metadata.version !== 2 ||
    metadata.firstAgentBranchAutoName?.status !== "pending"
  ) {
    return { attempted: false, renamed: false, branchName: null };
  }

  const getCurrentBranchImpl = options.getCurrentBranch ?? getCurrentBranch;
  const placeholderBranchName = metadata.firstAgentBranchAutoName.placeholderBranchName;
  if ((await getCurrentBranchImpl(options.cwd)) !== placeholderBranchName) {
    await markPaseoWorktreeFirstAgentBranchAutoNameAttempted(options.cwd);
    return { attempted: true, renamed: false, branchName: null };
  }

  await markPaseoWorktreeFirstAgentBranchAutoNameAttempted(options.cwd);

  const branchName = await options.generateBranchNameFromContext({
    cwd: options.cwd,
    firstAgentContext,
  });
  if (!branchName) {
    return { attempted: true, renamed: false, branchName: null };
  }
  const validation = validateBranchSlug(branchName);
  if (!validation.valid || branchName === placeholderBranchName) {
    return { attempted: true, renamed: false, branchName: null };
  }
  if ((await getCurrentBranchImpl(options.cwd)) !== placeholderBranchName) {
    return { attempted: true, renamed: false, branchName: null };
  }

  const localBranchExistsImpl = options.localBranchExists ?? localBranchExists;
  const targetName = await findAvailableBranchName({
    cwd: options.cwd,
    desiredName: branchName,
    placeholderBranchName,
    localBranchExists: localBranchExistsImpl,
  });
  if (!targetName) {
    return { attempted: true, renamed: false, branchName: null };
  }

  const renameCurrentBranchImpl = options.renameCurrentBranch ?? renameCurrentBranch;
  const renamedBranch = await renameCurrentBranchImpl(options.cwd, targetName);
  return {
    attempted: true,
    renamed: true,
    branchName: renamedBranch.currentBranch ?? targetName,
  };
}

const MAX_BRANCH_NAME_SUFFIX_ATTEMPTS = 50;

async function findAvailableBranchName(options: {
  cwd: string;
  desiredName: string;
  placeholderBranchName: string;
  localBranchExists: (cwd: string, branchName: string) => Promise<boolean>;
}): Promise<string | null> {
  const { cwd, desiredName, placeholderBranchName } = options;
  if (!(await options.localBranchExists(cwd, desiredName))) {
    return desiredName;
  }
  for (let suffix = 2; suffix <= MAX_BRANCH_NAME_SUFFIX_ATTEMPTS; suffix++) {
    const candidate = `${desiredName}-${suffix}`;
    if (candidate === placeholderBranchName) {
      continue;
    }
    if (!(await options.localBranchExists(cwd, candidate))) {
      return candidate;
    }
  }
  return null;
}

async function maybeMarkFirstAgentBranchAutoNameEligible(options: {
  createdWorktree: Awaited<ReturnType<typeof createWorktreeCore>>;
  input: Pick<CreatePaseoWorktreeInput, "branchName">;
}): Promise<void> {
  const { createdWorktree, input } = options;
  if (!createdWorktree.created || createdWorktree.intent.kind !== "branch-off") {
    return;
  }
  // A worktree manager plugin owns branch and directory naming, so skip silent renames.
  if (createdWorktree.worktree.worktreeManagerPluginId) {
    return;
  }
  // A branch the caller named is their choice; only a placeholder slug is replaced.
  if (input.branchName !== undefined) {
    return;
  }

  await writePaseoWorktreeFirstAgentBranchAutoNameMetadata(createdWorktree.worktree.worktreePath, {
    placeholderBranchName: createdWorktree.worktree.branchName,
  });
}
