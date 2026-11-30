import { readFileSync } from "node:fs";
import path from "node:path";
import { createDaemonClient } from "../lib/client.mjs";
import { spawnDaemonHost, waitForDaemonHealth } from "../lib/daemon.mjs";

export const meta = {
  name: "ui-rename-closed-agent",
  tier: "ui",
  hosts: 1,
  video: true,
  description:
    "Renaming a CLOSED agent (stored on disk, not loaded after a daemon restart) from its workspace " +
    "tab menu updates the title live, without a reload, in the renaming client and in a second " +
    "connected client, persists in the stored record, and does not resume the agent.",
};

const RESUMED_LOG = "Agent resumed from persistence";

let workspaceId = null;
/** The agent that gets renamed; its tab is never focused, so the UI never loads (resumes) it. */
let agentId = null;
/** A second agent in the same workspace; the clients open this one so the workspace is on screen. */
let companionId = null;
let oldTitle = null;
let newTitle = null;
/** A second Playwright page in the same browser context: the "other client". */
let otherPage = null;
/** Fresh authenticated client opened after the restart (the runner's client predates it). */
let freshClient = null;

function tabSelector() {
  return `[data-testid="workspace-tab-agent_${agentId}"]`;
}

function sidebarRowSelector(id) {
  return `[data-testid^="sidebar-agent-view-row-"][data-testid$="-${id}"]:not([data-testid^="sidebar-agent-view-row-time-"]):not([data-testid^="sidebar-agent-view-row-reminder-"]):not([data-testid^="sidebar-agent-view-row-menu-"]):not([data-testid^="sidebar-agent-view-row-open-"])`;
}

async function waitForExit(pid, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function resumedAgentIds(ctx) {
  const log = await ctx.readDaemonLog();
  return log
    .split("\n")
    .filter((line) => line.includes(RESUMED_LOG))
    .map((line) => /"agentId":"([^"]+)"/.exec(line)?.[1])
    .filter(Boolean);
}

/**
 * Load the app and open the companion agent through the sidebar's Agents view (the real user
 * path). Its workspace then shows both agents' tabs; the target's tab stays in the background.
 */
async function openWorkspaceViaCompanion(page, baseUrl) {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.locator('[data-testid="sidebar-view-toggle-agents"]').click({ timeout: 30_000 });
  const row = page.locator(sidebarRowSelector(companionId)).first();
  await row.waitFor({ state: "visible", timeout: 30_000 });
  await row.click();
  await page.locator(tabSelector()).waitFor({ state: "visible", timeout: 30_000 });
}

async function fetchStored(client, id) {
  const entry = await client.fetchAgent({ agentId: id });
  return entry?.agent ?? null;
}

export const steps = [
  {
    id: "seed",
    label: "Seed a workspace with two mock agents",
    narrate: "One workspace, two idle agents: the one we will rename, and a companion.",
    async run(ctx) {
      const client = ctx.host().client;
      oldTitle = `[${ctx.stack.runId}] Before rename`;
      newTitle = `[${ctx.stack.runId}] After rename`;
      const workspace = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: `[${ctx.stack.runId}] rename closed agent`,
      });
      workspaceId = workspace.workspace?.id;
      ctx.expect(Boolean(workspaceId), "workspace must have an id");
      const create = (title) =>
        client.createAgent({
          provider: "mock",
          cwd: ctx.fixtureRepo,
          workspaceId,
          title,
          modeId: "load-test",
          model: "e2e-fast-stream",
          initialPrompt: "say hello",
        });
      const target = await create(oldTitle);
      const companion = await create(`[${ctx.stack.runId}] Companion`);
      agentId = target.id;
      companionId = companion.id;
      for (const id of [agentId, companionId]) {
        await client.waitForAgentUpsert(id, (snapshot) => snapshot.status === "idle", 20_000);
      }
      const stored = await fetchStored(client, agentId);
      ctx.expect(stored?.title === oldTitle, `seeded title is ${stored?.title}`);
      return `workspace ${workspaceId}, agent ${agentId} idle as "${oldTitle}", companion ${companionId}`;
    },
  },
  {
    id: "close",
    label: "Gracefully restart the daemon so the agents are closed",
    narrate: "Restarting the daemon unloads the agents: they are now only stored records.",
    async run(ctx) {
      const commander = ctx.host("commander");
      const pidInfo = JSON.parse(readFileSync(path.join(commander.home, "paseo.pid"), "utf8"));
      process.kill(pidInfo.pid, "SIGTERM");
      ctx.expect(await waitForExit(pidInfo.pid, 60_000), `daemon ${pidInfo.pid} exited`);
      if (commander.pid && commander.pid !== pidInfo.pid) {
        await waitForExit(commander.pid, 30_000);
      }
      spawnDaemonHost({
        hostName: "commander",
        homeDir: commander.home,
        port: commander.port,
        webUiDistDir: ctx.stack.webUiDistDir,
        password: ctx.password,
        skillsHome: path.join(ctx.stack.runDir, "home"),
      });
      const boot = await waitForDaemonHealth({
        homeDir: commander.home,
        expectedPort: commander.port,
        timeoutMs: 60_000,
      });
      // The runner's client predates the restart; open a fresh one. Never prompt the agent.
      freshClient = createDaemonClient(
        commander.wsUrl,
        `verify-${ctx.stack.runId}-rename-closed-${Date.now().toString(36)}`,
        ctx.password,
        { appVersion: "0.1.70", reconnect: { enabled: false } },
      );
      await freshClient.connect();
      const stored = await fetchStored(freshClient, agentId);
      ctx.expect(stored?.status === "closed", `agent status after restart is ${stored?.status}`);
      ctx.expect(stored?.title === oldTitle, `stored title after restart is ${stored?.title}`);
      return `daemon pid ${pidInfo.pid} restarted, healthy on ${boot.port} in ${boot.bootMs}ms; agent ${agentId} status=${stored.status}`;
    },
  },
  {
    id: "open-two-clients",
    label: "Open the workspace in two web clients",
    narrate: "Two browser pages show the workspace; the closed agent's tab says Before rename.",
    async run(ctx) {
      const page = ctx.page;
      const baseUrl = ctx.host().httpUrl;
      await openWorkspaceViaCompanion(page, baseUrl);
      otherPage = await page.context().newPage();
      await openWorkspaceViaCompanion(otherPage, baseUrl);
      for (const [name, p] of [
        ["client 1", page],
        ["client 2", otherPage],
      ]) {
        const text = (await p.locator(tabSelector()).innerText()).trim();
        ctx.expect(text.includes(oldTitle), `${name} tab shows "${text}", expected "${oldTitle}"`);
      }
      const stored = await fetchStored(freshClient, agentId);
      ctx.expect(
        stored?.status === "closed",
        `opening the workspace must leave the agent closed; status is ${stored?.status}`,
      );
      const resumed = await resumedAgentIds(ctx);
      ctx.expect(!resumed.includes(agentId), `agent ${agentId} was resumed: ${resumed}`);
      await ctx.shot("before");
      return `both clients show tab "${oldTitle}"; agent still ${stored.status}; resumed so far: ${resumed.join(",") || "none"}`;
    },
  },
  {
    id: "rename",
    label: "Rename the closed agent from its workspace tab menu",
    narrate: "Right-click the tab, choose Rename, type the new title and submit.",
    async run(ctx) {
      const page = ctx.page;
      await page.locator(tabSelector()).click({ button: "right", timeout: 15_000 });
      const renameItem = page.locator(
        `[data-testid^="workspace-tab-context-"][data-testid$="-rename"]`,
      );
      await renameItem.first().waitFor({ state: "visible", timeout: 15_000 });
      await renameItem.first().click();
      const modalId = `workspace-tab-rename-modal-agent-${agentId}`;
      const input = page.locator(`[data-testid="${modalId}-input"]`);
      await input.waitFor({ state: "visible", timeout: 15_000 });
      await input.fill(newTitle);
      await page.locator(`[data-testid="${modalId}-submit"]`).click();
      await input.waitFor({ state: "detached", timeout: 15_000 });
      return `submitted rename to "${newTitle}"`;
    },
  },
  {
    id: "live-update",
    label: "Both clients show the new title without reloading",
    narrate: "The renaming client and the other client both show After rename, no reload.",
    async run(ctx) {
      const page = ctx.page;
      await page
        .locator(tabSelector())
        .filter({ hasText: newTitle })
        .waitFor({ state: "visible", timeout: 30_000 });
      await otherPage
        .locator(tabSelector())
        .filter({ hasText: newTitle })
        .waitFor({ state: "visible", timeout: 30_000 });
      await otherPage
        .locator(sidebarRowSelector(agentId))
        .filter({ hasText: newTitle })
        .first()
        .waitFor({ state: "visible", timeout: 30_000 });
      const stored = await fetchStored(freshClient, agentId);
      ctx.expect(stored?.title === newTitle, `stored title is ${stored?.title}`);
      ctx.expect(
        stored?.status === "closed",
        `rename must not resume the agent; status is ${stored?.status}`,
      );
      const resumed = await resumedAgentIds(ctx);
      ctx.expect(!resumed.includes(agentId), `agent ${agentId} was resumed: ${resumed}`);
      await ctx.shot("after");
      return `client 1 tab, client 2 tab and sidebar row show "${newTitle}"; stored title updated; agent still ${stored.status}`;
    },
  },
  {
    id: "persist",
    label: "The new title survives a reload",
    narrate: "After a reload the tab still says After rename.",
    async run(ctx) {
      const page = ctx.page;
      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .locator(tabSelector())
        .filter({ hasText: newTitle })
        .waitFor({ state: "visible", timeout: 30_000 });
      const text = (await page.locator(tabSelector()).innerText()).trim();
      ctx.expect(!text.includes(oldTitle), `tab still shows the old title: "${text}"`);
      await otherPage.close().catch(() => {});
      await freshClient.close().catch(() => {});
      return `after reload the tab shows "${text}"`;
    },
  },
];
