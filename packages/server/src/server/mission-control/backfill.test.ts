import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Logger } from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { AgentManager } from "../agent/agent-manager.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import { runIdentityBackfill, type IdentityBackfillOptions } from "./backfill.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const target of cleanupPaths.splice(0)) {
    rmSync(target, { recursive: true, force: true });
  }
});

function createLogger() {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => logger,
  };
  return logger;
}

function createHarness(completion: (prompt: string) => Promise<string | null>) {
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-backfill-"));
  cleanupPaths.push(cwd);
  const records = ["a", "b", "c"].map(
    (id) =>
      ({
        id: `agent-${id}`,
        provider: "omp",
        cwd,
        workspaceId: "wks-1",
        title: `Task ${id}`,
        lastStatus: "closed",
      }) as StoredAgentRecord,
  );
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "wks-1",
    projectId: "project-1",
    cwd,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const metadataCompletion = vi.fn(completion);
  const createAgent = vi.fn();
  const setAgentShortDescription = vi.fn(async () => {});
  const upsertWorkspace = vi.fn(async () => {});
  const logger = createLogger();
  const options: IdentityBackfillOptions = {
    agentManager: {
      getMetadataCompletion: () => metadataCompletion,
      setAgentShortDescription,
      createAgent,
    } as unknown as AgentManager,
    agentStorage: { readFleetInventory: async () => records },
    naming: { backfillMissingNames: async () => 0 },
    workspaceRegistry: { listAll: async () => [workspace], upsert: upsertWorkspace },
    readDaemonConfig: () => ({}),
    logger: logger as unknown as Logger,
  };
  return {
    options,
    logger,
    metadataCompletion,
    createAgent,
    setAgentShortDescription,
    upsertWorkspace,
  };
}

describe("runIdentityBackfill", () => {
  test("stops at the first item when the metadataModel is unreachable, starting no agent", async () => {
    const harness = createHarness(async () => {
      throw new TypeError("fetch failed");
    });

    const report = await runIdentityBackfill(harness.options);

    expect(harness.metadataCompletion).toHaveBeenCalledTimes(1);
    expect(harness.createAgent).not.toHaveBeenCalled();
    expect(harness.setAgentShortDescription).not.toHaveBeenCalled();
    expect(harness.upsertWorkspace).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      descriptionsGenerated: 0,
      workspacesTitled: 0,
      metadataModelUnavailable: true,
    });
    expect(harness.logger.warn).toHaveBeenCalledTimes(1);
    expect(harness.logger.warn).toHaveBeenCalledWith(
      { err: "metadataModel request failed: fetch failed", reason: "request_failed" },
      "Identity backfill: metadataModel unavailable; generation skipped until the next run",
    );
  });

  test("skips generation without an agent when no metadataModel is configured", async () => {
    const harness = createHarness(async () => null);

    const report = await runIdentityBackfill(harness.options);

    expect(harness.metadataCompletion).toHaveBeenCalledTimes(1);
    expect(harness.createAgent).not.toHaveBeenCalled();
    expect(report.metadataModelUnavailable).toBe(true);
  });

  test("generates descriptions and workspace titles through the metadataModel", async () => {
    const harness = createHarness(async () =>
      JSON.stringify({
        description: "Fixes the login flow.",
        title: "Fix login flow",
        branch: "fix-login-flow",
      }),
    );

    const report = await runIdentityBackfill(harness.options);

    expect(harness.createAgent).not.toHaveBeenCalled();
    expect(harness.setAgentShortDescription).toHaveBeenCalledTimes(3);
    expect(harness.setAgentShortDescription).toHaveBeenCalledWith(
      "agent-a",
      "Fixes the login flow.",
    );
    expect(harness.upsertWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "wks-1", title: "Fix login flow" }),
    );
    expect(report).toMatchObject({
      descriptionsGenerated: 3,
      workspacesTitled: 1,
      metadataModelUnavailable: false,
    });
  });
});
