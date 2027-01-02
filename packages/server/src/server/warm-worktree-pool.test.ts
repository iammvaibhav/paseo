import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { WarmWorktreePoolManager } from "./warm-worktree-pool.js";
import { listPaseoWorktrees, type WorktreeSource } from "../utils/worktree.js";
import {
  readPaseoWorktreeMetadata,
  readPaseoWorktreeRuntimePort,
} from "../utils/worktree-metadata.js";
import { createPaseoWorktree, type CreatePaseoWorktreeDeps } from "./paseo-worktree-service.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";
import type { ForgeService } from "../services/forge-service.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";

const projectConfigStore = createTestProjectConfigStore();
function createTestGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync("git config user.name 'Paseo Test' && git config user.email 'test@paseo.sh'", {
    cwd: dir,
    stdio: "ignore",
  });
  writeFileSync(join(dir, "README.md"), "# Test Repo\n", "utf8");
  writeFileSync(
    join(dir, "paseo.json"),
    JSON.stringify({ worktree: { setup: ["echo setup-ran >> setup.log"] } }),
    "utf8",
  );
  execSync("git add . && git commit -m 'Initial commit'", { cwd: dir, stdio: "ignore" });
}

describe("WarmWorktreePoolManager", () => {
  let tempBase: string;
  let paseoHome: string;
  let worktreesRoot: string;
  let repoDir: string;
  let logger: pino.Logger;

  beforeEach(() => {
    tempBase = join(tmpdir(), `paseo-wt-pool-test-${randomUUID()}`);
    paseoHome = join(tempBase, ".paseo");
    worktreesRoot = join(tempBase, "worktrees");
    repoDir = join(tempBase, "repo");
    mkdirSync(tempBase, { recursive: true });
    mkdirSync(paseoHome, { recursive: true });
    mkdirSync(worktreesRoot, { recursive: true });
    createTestGitRepo(repoDir);
    logger = pino({ level: "silent" });
  });

  afterEach(() => {
    try {
      rmSync(tempBase, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  test("provisions an idle warm worktree and reports status", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);

    const status = manager.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.targetIdle).toBe(1);
    expect(status.pools).toHaveLength(1);
    expect(status.pools[0].idleCount).toBe(1);
    expect(status.pools[0].worktrees).toHaveLength(1);
    expect(status.pools[0].worktrees[0].slug.startsWith(".")).toBe(false);
    expect(existsSync(status.pools[0].worktrees[0].path)).toBe(true);

    // Verify setup commands ran during warming
    expect(existsSync(join(status.pools[0].worktrees[0].path, "setup.log"))).toBe(true);

    // Verify listPaseoWorktrees filters out warm worktree by default
    const regularList = await listPaseoWorktrees({ cwd: repoDir, paseoHome, worktreesRoot });
    expect(regularList).toHaveLength(0);

    // Verify listPaseoWorktrees includes warm worktree when requested
    const fullList = await listPaseoWorktrees({
      cwd: repoDir,
      paseoHome,
      worktreesRoot,
      includeWarm: true,
    });
    expect(fullList).toHaveLength(1);
    expect(fullList[0].path).toBe(status.pools[0].worktrees[0].path);

    await manager.stop();
  });

  test("provisions from paseo.json worktree.warmPool.baseRef instead of the default branch", async () => {
    execSync("git checkout -b custom-base", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "custom-base-only.txt"), "from custom-base", "utf8");
    execSync("git add . && git commit -m 'custom-base commit'", { cwd: repoDir, stdio: "ignore" });
    const customHead = execSync("git rev-parse HEAD", { cwd: repoDir }).toString().trim();
    execSync("git checkout main", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: ["echo setup-ran > setup.log"],
          warmPool: { enabled: true, targetIdle: 1, baseRef: "custom-base" },
        },
      }),
      "utf8",
    );

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);

    const status = manager.getStatus();
    expect(status.pools[0].idleCount).toBe(1);
    const warmPath = status.pools[0].worktrees[0].path;
    expect(status.pools[0].worktrees[0].baseBranch).toBe("custom-base");
    expect(existsSync(join(warmPath, "custom-base-only.txt"))).toBe(true);
    const warmHead = execSync("git rev-parse HEAD", { cwd: warmPath }).toString().trim();
    expect(warmHead).toBe(customHead);

    await manager.stop();
  });

  test("readConfig.baseRef overrides paseo.json when both are set", async () => {
    execSync("git checkout -b from-json", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "from-json.txt"), "json", "utf8");
    execSync("git add . && git commit -m 'from-json'", { cwd: repoDir, stdio: "ignore" });
    execSync("git checkout main", { cwd: repoDir, stdio: "ignore" });
    execSync("git checkout -b from-config", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "from-config.txt"), "config", "utf8");
    execSync("git add . && git commit -m 'from-config'", { cwd: repoDir, stdio: "ignore" });
    const configHead = execSync("git rev-parse HEAD", { cwd: repoDir }).toString().trim();
    execSync("git checkout main", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: ["echo setup-ran > setup.log"],
          warmPool: { baseRef: "from-json" },
        },
      }),
      "utf8",
    );

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
      readConfig: () => ({ baseRef: "from-config" }),
    });

    await manager.replenish(repoDir);

    const warmPath = manager.getStatus().pools[0].worktrees[0].path;
    expect(existsSync(join(warmPath, "from-config.txt"))).toBe(true);
    expect(existsSync(join(warmPath, "from-json.txt"))).toBe(false);
    const warmHead = execSync("git rev-parse HEAD", { cwd: warmPath }).toString().trim();
    expect(warmHead).toBe(configHead);

    await manager.stop();
  });

  test("claims a warm worktree in place for branch-off and reuses its setup", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);
    const warmPath = manager.getStatus().pools[0].worktrees[0].path;
    // Setup ran with this port; the workspace's services must get the same one.
    const provisionedPort = await readPaseoWorktreeRuntimePort(warmPath);
    expect(provisionedPort).not.toBeNull();

    const source: WorktreeSource = {
      kind: "branch-off",
      branchName: "feature-warm-test",
      baseBranch: "main",
    };

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "feature-warm-test",
      source,
      paseoHome,
      worktreesRoot,
    });

    expect(result?.claimed).toBe(true);
    // No `git worktree move`: the tree stays where it was provisioned.
    expect(result?.worktree.worktreePath).toBe(warmPath);
    expect(result?.worktree.branchName).toBe("feature-warm-test");
    // Same commit and same setup commands, so the provisioning run counts.
    expect(result?.setupPrepared).toBe(true);
    expect(readFileSync(join(warmPath, "setup.log"), "utf8")).toBe("setup-ran\n");

    const currentBranch = execSync("git branch --show-current", { cwd: warmPath })
      .toString()
      .trim();
    expect(currentBranch).toBe("feature-warm-test");
    expect((await readPaseoWorktreeMetadata(warmPath))?.baseRefName).toBe("main");
    expect(await readPaseoWorktreeRuntimePort(warmPath)).toBe(provisionedPort);

    // Claimed trees are ordinary worktrees again.
    const listed = await listPaseoWorktrees({ cwd: repoDir, paseoHome, worktreesRoot });
    expect(listed.map((entry) => entry.path)).toEqual([warmPath]);

    await manager.stop();
  });

  test("after the base moves, provisions a tree at the new tip and retires the stale one", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
      maintenanceIntervalMs: 0,
    });
    await manager.replenish(repoDir);
    const stalePath = manager.getStatus().pools[0].worktrees[0].path;

    writeFileSync(join(repoDir, "landed.txt"), "new commit on main\n", "utf8");
    execSync("git add . && git commit -m 'land'", { cwd: repoDir, stdio: "ignore" });
    const newTip = execSync("git rev-parse HEAD", { cwd: repoDir }).toString().trim();

    await manager.replenish(repoDir);
    // The fresh tree now covers the target; the next pass retires the stale one.
    await manager.replenish(repoDir);

    const worktrees = manager.getStatus().pools[0].worktrees;
    expect(worktrees).toHaveLength(1);
    expect(worktrees[0].path).not.toBe(stalePath);
    expect(existsSync(stalePath)).toBe(false);

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "after-land",
      source: { kind: "branch-off", branchName: "after-land", baseBranch: "main" },
      paseoHome,
      worktreesRoot,
    });
    expect(result?.setupPrepared).toBe(true);
    expect(execSync("git rev-parse HEAD", { cwd: worktrees[0].path }).toString().trim()).toBe(
      newTip,
    );

    await manager.stop();
  });

  test("cuts warm trees from origin's tip and claims onto origin's base without fetching", async () => {
    const remoteDir = join(tempBase, "origin.git");
    execSync(`git init --bare -b main "${remoteDir}"`, { stdio: "ignore" });
    execSync(`git remote add origin "${remoteDir}"`, { cwd: repoDir, stdio: "ignore" });
    execSync("git push -q origin main", { cwd: repoDir, stdio: "ignore" });
    // Origin moves ahead of the local branch; the local fetch sees it.
    const otherClone = join(tempBase, "other");
    execSync(`git clone -q "${remoteDir}" "${otherClone}"`, { stdio: "ignore" });
    execSync(
      "git -c user.name=o -c user.email=o@o commit -q --allow-empty -m 'origin ahead' && git push -q origin main",
      { cwd: otherClone, stdio: "ignore" },
    );
    execSync("git fetch -q origin", { cwd: repoDir, stdio: "ignore" });
    const originTip = execSync("git rev-parse origin/main", { cwd: repoDir }).toString().trim();

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
      maintenanceIntervalMs: 0,
    });
    await manager.replenish(repoDir);
    const warmPath = manager.getStatus().pools[0].worktrees[0].path;
    expect(execSync("git rev-parse HEAD", { cwd: warmPath }).toString().trim()).toBe(originTip);

    // Origin moves again, but nothing fetches: the claim must not reach the
    // network, so it branches from the cached tracking ref with setup reused.
    execSync(
      "git -c user.name=o -c user.email=o@o commit -q --allow-empty -m 'unfetched' && git push -q origin main",
      { cwd: otherClone, stdio: "ignore" },
    );
    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "from-origin",
      source: { kind: "branch-off", branchName: "from-origin", baseBranch: "origin/main" },
      paseoHome,
      worktreesRoot,
    });

    expect(result?.setupPrepared).toBe(true);
    expect(execSync("git rev-parse HEAD", { cwd: warmPath }).toString().trim()).toBe(originTip);
    expect(execSync("git rev-parse origin/main", { cwd: repoDir }).toString().trim()).toBe(
      originTip,
    );
    await manager.stop();
  });

  test("cuts a configured baseRef from its local branch when it is ahead of origin", async () => {
    const remoteDir = join(tempBase, "origin.git");
    execSync(`git init --bare -b main "${remoteDir}"`, { stdio: "ignore" });
    execSync(`git remote add origin "${remoteDir}"`, { cwd: repoDir, stdio: "ignore" });
    execSync("git branch custom && git push -q origin main custom", {
      cwd: repoDir,
      stdio: "ignore",
    });
    execSync("git fetch -q origin", { cwd: repoDir, stdio: "ignore" });
    // Landed locally, not pushed yet: a create that names no base resolves the configured
    // `custom` to the local branch (worktree-core resolveDefaultBaseRefForCreate).
    execSync(
      "git checkout -q custom && git commit -q --allow-empty -m landed && git checkout -q main",
      {
        cwd: repoDir,
        stdio: "ignore",
      },
    );
    const localTip = execSync("git rev-parse refs/heads/custom", { cwd: repoDir })
      .toString()
      .trim();

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
      maintenanceIntervalMs: 0,
      readConfig: () => ({ baseRef: "custom" }),
    });
    await manager.replenish(repoDir);
    const warmPath = manager.getStatus().pools[0].worktrees[0].path;
    expect(execSync("git rev-parse HEAD", { cwd: warmPath }).toString().trim()).toBe(localTip);

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "from-custom",
      source: { kind: "branch-off", branchName: "from-custom", baseBranch: "refs/heads/custom" },
      paseoHome,
      worktreesRoot,
    });
    expect(result?.setupPrepared).toBe(true);
    await manager.stop();
  });

  test("a stale warm tree is still claimable but reports its setup as not prepared", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
      maintenanceIntervalMs: 0,
    });
    await manager.replenish(repoDir);

    writeFileSync(join(repoDir, "landed.txt"), "new commit on main\n", "utf8");
    execSync("git add . && git commit -m 'land'", { cwd: repoDir, stdio: "ignore" });

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "stale-claim",
      source: { kind: "branch-off", branchName: "stale-claim", baseBranch: "main" },
      paseoHome,
      worktreesRoot,
    });

    expect(result?.claimed).toBe(true);
    expect(result?.setupPrepared).toBe(false);
    expect(existsSync(join(result!.worktree.worktreePath, "landed.txt"))).toBe(true);
    await manager.stop();
  });

  test("claims warm worktree for checkout-branch", async () => {
    // Create an existing branch in repo
    execSync("git branch existing-feature", { cwd: repoDir, stdio: "ignore" });

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);

    const source: WorktreeSource = {
      kind: "checkout-branch",
      branchName: "existing-feature",
    };

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "existing-feature",
      source,
      paseoHome,
      worktreesRoot,
    });

    expect(result).not.toBeNull();
    expect(result?.claimed).toBe(true);
    expect(result?.worktree.branchName).toBe("existing-feature");

    const currentBranch = execSync("git branch --show-current", {
      cwd: result!.worktree.worktreePath,
    })
      .toString()
      .trim();
    expect(currentBranch).toBe("existing-feature");

    await manager.stop();
  });

  test("branch-off honors sourcePlan's resolved base when requested branch name collides with an existing local branch", async () => {
    // Regression test: a naive "no baseBranch specified => branch off whatever the
    // warm worktree's detached HEAD already points at" fast path is WRONG here.
    // resolveWorktreeSourcePlan bases the new branch off the EXISTING colliding
    // branch, not off main, precisely because the requested name already exists.
    execSync("git checkout -b feature-x", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "feature-x-only.txt"), "distinguishing content", "utf8");
    execSync("git add . && git commit -m 'feature-x commit'", { cwd: repoDir, stdio: "ignore" });
    const featureXHead = execSync("git rev-parse feature-x", { cwd: repoDir }).toString().trim();
    execSync("git checkout main", { cwd: repoDir, stdio: "ignore" });

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "feature-x-claim",
      source: { kind: "branch-off", branchName: "feature-x", baseBranch: "main" },
      paseoHome,
      worktreesRoot,
    });

    expect(result).not.toBeNull();
    const claimedHead = execSync("git rev-parse HEAD", {
      cwd: result!.worktree.worktreePath,
    })
      .toString()
      .trim();
    // The claimed worktree must be based on feature-x's tip, not main's.
    expect(claimedHead).toBe(featureXHead);
    expect(existsSync(join(result!.worktree.worktreePath, "feature-x-only.txt"))).toBe(true);

    await manager.stop();
  });

  test("checkout-change-request checks out the fetched PR content, not the base branch", async () => {
    // Regression test: the warm claim path must check out the branch
    // resolveWorktreeSourcePlan already fetched via fetchWorktreeCheckoutRefs, not
    // reset it to the PR's base branch (which would silently discard the PR diff).
    const remoteDir = join(tempBase, "remote.git");
    execSync(`git init --bare -b main "${remoteDir}"`, { stdio: "ignore" });
    execSync(`git remote add origin "${remoteDir}"`, { cwd: repoDir, stdio: "ignore" });
    execSync("git push origin main", { cwd: repoDir, stdio: "ignore" });
    execSync("git checkout -b pr-content", { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "pr-only.txt"), "pr diff content", "utf8");
    execSync("git add . && git commit -m 'pr commit'", { cwd: repoDir, stdio: "ignore" });
    execSync("git push origin pr-content", { cwd: repoDir, stdio: "ignore" });
    execSync("git checkout main", { cwd: repoDir, stdio: "ignore" });
    execSync("git branch -D pr-content", { cwd: repoDir, stdio: "ignore" });

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "pr-claim",
      source: {
        kind: "checkout-change-request",
        forge: "github",
        changeRequestNumber: 42,
        headRef: "pr-content",
        baseRefName: "main",
        checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/heads/pr-content" }],
      },
      paseoHome,
      worktreesRoot,
    });

    expect(result).not.toBeNull();
    expect(existsSync(join(result!.worktree.worktreePath, "pr-only.txt"))).toBe(true);

    await manager.stop();
  });

  test("automatically replenishes pool in background after claiming", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);
    expect(manager.getStatus().pools[0]?.idleCount).toBe(1);

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "first-claim",
      source: { kind: "branch-off", branchName: "first-claim", baseBranch: "main" },
      paseoHome,
      worktreesRoot,
    });
    expect(result?.claimed).toBe(true);

    // Wait for background replenishment to complete
    await manager.replenish(repoDir);
    const updatedStatus = manager.getStatus();
    expect(updatedStatus.pools[0]?.idleCount).toBe(1);
    expect(updatedStatus.pools[0]?.worktrees[0]?.slug).not.toBe("first-claim");

    await manager.stop();
  });

  test("backs off instead of retrying every cycle when worktree.setup keeps failing", async () => {
    // Regression test for the retry-churn seen in production: a broken worktree.setup
    // (e.g. a wiped node_modules) failed provisioning 13 times in 9 minutes, each
    // attempt paying a git worktree add + failed setup + cleanup.
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({ worktree: { setup: ["exit 1"] } }),
      "utf8",
    );
    execSync("git add . && git commit -m 'break setup'", { cwd: repoDir, stdio: "ignore" });

    const attempts: string[] = [];
    const capturingLogger = {
      child: () => capturingLogger,
      info: (_fields: unknown, msg?: string) => {
        if (msg === "Provisioning idle warm worktree") attempts.push(msg);
      },
      warn: () => {},
      debug: () => {},
      error: () => {},
    } as unknown as pino.Logger;

    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger: capturingLogger,
      projectConfigStore,
      now: () => new Date(clock),
      maintenanceIntervalMs: 0,
    });

    // First attempt runs and fails, arming the backoff window.
    await manager.replenish(repoDir);
    expect(manager.getStatus().pools[0]?.idleCount ?? 0).toBe(0);
    expect(attempts).toHaveLength(1);

    // Immediate retries inside the backoff window must not attempt provisioning at all.
    await manager.replenish(repoDir);
    await manager.replenish(repoDir);
    expect(attempts).toHaveLength(1);

    // Once the window elapses it tries again, so a repaired setup self-heals.
    clock += 61_000;
    await manager.replenish(repoDir);
    expect(attempts).toHaveLength(2);

    await manager.stop();
  });

  test("refills only after the claimed create has had its head start", async () => {
    const lines: Array<{ msg?: string; time?: number }> = [];
    const capturingLogger = pino(
      { level: "info" },
      {
        write(chunk: string) {
          try {
            lines.push(JSON.parse(chunk) as { msg?: string; time?: number });
          } catch {
            // ignore non-JSON
          }
        },
      },
    );
    const refillAfterClaimDelayMs = 300;

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger: capturingLogger,
      projectConfigStore,
      maintenanceIntervalMs: 0,
      refillAfterClaimDelayMs,
    });

    await manager.replenish(repoDir);
    expect(manager.getStatus().pools[0]?.idleCount).toBe(1);

    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "claim-before-refill",
      source: { kind: "branch-off", branchName: "claim-before-refill", baseBranch: "main" },
      paseoHome,
      worktreesRoot,
    });
    expect(result?.claimed).toBe(true);

    const claimed = lines.find((line) => line.msg === "Successfully claimed warm worktree");
    expect(claimed).toBeTruthy();
    // Waits on the refill the claim schedules; the delay is the behavior under test.
    const isProvision = (line: { msg?: string }) => line.msg === "Provisioning idle warm worktree";
    const secondProvision = await vi.waitFor(
      () => {
        const provision = lines.filter(isProvision)[1];
        if (!provision) throw new Error("refill has not started");
        return provision;
      },
      { timeout: 5_000 },
    );
    expect(Number(secondProvision.time)).toBeGreaterThanOrEqual(
      Number(claimed?.time ?? 0) + refillAfterClaimDelayMs,
    );

    await manager.stop();
  });

  test("checkout-branch of the warm baseRef does not rewrite files already at that SHA", async () => {
    execSync("git branch existing-at-head", { cwd: repoDir, stdio: "ignore" });
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });
    await manager.replenish(repoDir);
    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "existing-at-head",
      source: { kind: "checkout-branch", branchName: "existing-at-head" },
      paseoHome,
      worktreesRoot,
    });
    expect(result?.claimed).toBe(true);
    const currentBranch = execSync("git branch --show-current", {
      cwd: result!.worktree.worktreePath,
    })
      .toString()
      .trim();
    expect(currentBranch).toBe("existing-at-head");
    expect(existsSync(join(result!.worktree.worktreePath, "setup.log"))).toBe(true);
    await manager.stop();
  });

  test("returns null when pool is empty and triggers replenishment", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    // Do NOT replenish upfront (pool is empty)
    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "cold-fallback",
      source: { kind: "branch-off", branchName: "cold-fallback" },
      paseoHome,
      worktreesRoot,
    });

    // Should return null so caller falls back to cold creation
    expect(result).toBeNull();

    await manager.stop();
  });

  test("returns null when pool is disabled", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: false,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);
    const result = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "disabled-test",
      source: { kind: "branch-off", branchName: "disabled-test" },
      paseoHome,
      worktreesRoot,
    });

    expect(result).toBeNull();
    await manager.stop();
  });

  test("gracefully skips non-git directories", async () => {
    const nonGitDir = join(tempBase, "non-git-dir");
    mkdirSync(nonGitDir, { recursive: true });

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    // Should not throw
    await expect(manager.replenish(nonGitDir)).resolves.not.toThrow();

    const claimResult = await manager.claim({
      repoRoot: nonGitDir,
      worktreeSlug: "non-git-claim",
      source: { kind: "branch-off", branchName: "non-git-claim" },
      paseoHome,
      worktreesRoot,
    });

    expect(claimResult).toBeNull();
    await manager.stop();
  });

  test("pools repos whose worktrees carry initialized submodules", async () => {
    // `git worktree move` refuses trees with initialized submodules, which used
    // to keep such repos out of the pool entirely. Claims no longer move.
    const subRepo = join(tempBase, "sub");
    createTestGitRepo(subRepo);
    execSync("git -c protocol.file.allow=always submodule add ../sub sub", {
      cwd: repoDir,
      stdio: "ignore",
    });
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: { setup: ["git -c protocol.file.allow=always submodule update --init"] },
      }),
      "utf8",
    );
    execSync("git add . && git commit -m 'add submodule'", { cwd: repoDir, stdio: "ignore" });

    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);
    const warmPath = manager.getStatus().pools[0].worktrees[0].path;
    expect(existsSync(join(warmPath, "sub", "README.md"))).toBe(true);

    const claimResult = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "submodule-claim",
      source: { kind: "branch-off", branchName: "submodule-claim", baseBranch: "main" },
      paseoHome,
      worktreesRoot,
    });
    expect(claimResult?.claimed).toBe(true);
    expect(claimResult?.worktree.worktreePath).toBe(warmPath);
    expect(claimResult?.setupPrepared).toBe(true);
    await manager.stop();
  });

  test("never hands out a tree that is still provisioning, even behind a symlinked root", async () => {
    // Production regression: ~/.paseo was a symlink, the in-flight record kept
    // the unresolved path while `git worktree list` reported the realpath, and
    // discovery added the half-provisioned tree as idle for a claim to steal.
    const realHome = join(tempBase, "real-home");
    mkdirSync(realHome, { recursive: true });
    const linkedHome = join(tempBase, "linked-home");
    symlinkSync(realHome, linkedHome);
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({ worktree: { setup: ["sleep 2"] } }),
      "utf8",
    );
    execSync("git add . && git commit -m 'slow setup'", { cwd: repoDir, stdio: "ignore" });

    const manager = new WarmWorktreePoolManager({
      paseoHome: linkedHome,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
      maintenanceIntervalMs: 0,
    });
    const provisioning = manager.replenish(repoDir);
    // Wait until git itself lists the tree: the window the old race hit.
    await vi.waitFor(
      async () => {
        const all = await listPaseoWorktrees({
          cwd: repoDir,
          paseoHome: linkedHome,
          includeWarm: true,
        });
        expect(all).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    const claimed = await manager.claim({
      repoRoot: repoDir,
      worktreeSlug: "too-early",
      source: { kind: "branch-off", branchName: "too-early" },
      paseoHome: linkedHome,
    });
    expect(claimed).toBeNull();
    // And listings keep the in-flight tree hidden.
    expect(await listPaseoWorktrees({ cwd: repoDir, paseoHome: linkedHome })).toHaveLength(0);

    await provisioning;
    expect(manager.getStatus().pools[0]?.idleCount).toBe(1);
    await manager.stop();
  });

  test("prunes and cleans up dead worktrees", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);
    const warmPath = manager.getStatus().pools[0].worktrees[0].path;

    // Simulate external deletion of warm worktree directory
    rmSync(warmPath, { recursive: true, force: true });

    await manager.prune(repoDir);
    expect(manager.getStatus().pools[0]?.idleCount).toBe(0);

    await manager.stop();
  });
  test("integrates with createPaseoWorktree via warmWorktreePool dependency", async () => {
    const manager = new WarmWorktreePoolManager({
      paseoHome,
      worktreesRoot,
      targetIdle: 1,
      enabled: true,
      logger,
      projectConfigStore,
    });

    await manager.replenish(repoDir);
    expect(manager.getStatus().pools[0]?.idleCount).toBe(1);

    const workspaceGitService = {
      getCheckout: async () => ({
        isGit: true,
        rootPath: repoDir,
        worktreeRoot: null,
        mainRepoRoot: repoDir,
        remoteUrl: null,
      }),
      getSnapshot: async () => ({ forge: { pullRequest: null } }),
      peekSnapshot: async () => null,
      resolveRepoRoot: async () => repoDir,
      resolveDefaultBranch: async () => "main",
      hasOriginTrackingBranch: async () => false,
      resolveForge: async () => ({ forge: "none", service: { listPullRequests: async () => [] } }),
    };

    const workspaceProvisioning: CreatePaseoWorktreeDeps["workspaceProvisioning"] = {
      createWorkspaceForWorktree: async (input) => {
        const ws: PersistedWorkspaceRecord = {
          workspaceId: "wks_warm_test",
          projectId: "prj_test",
          cwd: input.cwd,
          worktreeRoot: input.worktreeRoot,
          branch: input.branch,
          kind: "created_worktree",
          displayName: "integrated-claim",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          archivedAt: null,
        };
        return ws;
      },
    };

    const result = await createPaseoWorktree(
      {
        cwd: repoDir,
        worktreeSlug: "integrated-claim",
        branchName: "integrated-claim",
        paseoHome,
        worktreesRoot,
      },
      {
        github: {
          listPullRequests: async () => [],
          listIssues: async () => [],
          searchIssuesAndPrs: async () => ({ items: [], featuresEnabled: true }),
          invalidate: () => {},
        } as unknown as ForgeService,
        workspaceGitService:
          workspaceGitService as unknown as CreatePaseoWorktreeDeps["workspaceGitService"],
        workspaceProvisioning,
        warmWorktreePool: manager,
      },
    );

    expect(result.created).toBe(true);
    expect(result.worktree.branchName).toBe("integrated-claim");
    expect(result.workspace.workspaceId).toBe("wks_warm_test");
    expect(existsSync(result.worktree.worktreePath)).toBe(true);

    await manager.stop();
  });
});
