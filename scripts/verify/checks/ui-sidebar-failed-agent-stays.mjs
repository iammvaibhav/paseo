import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnDaemonHost, waitForDaemonHealth } from "../lib/daemon.mjs";

export const meta = {
  name: "ui-sidebar-failed-agent-stays",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Agents whose last turn failed, or was cut off by a daemon stop or crash, stay in the sidebar's " +
    "Agents view with a red dot after they were opened, at desktop and phone width, until they run " +
    "again. Finished and never-prompted agents stay listed too.",
};

const agents = {};

function rowSelector(agentId) {
  return `[data-testid^="sidebar-agent-view-row-"][data-testid$="-${agentId}"]:not([data-testid^="sidebar-agent-view-row-time-"]):not([data-testid^="sidebar-agent-view-row-reminder-"])`;
}

async function pollFor(fetchValue, description, timeoutMs = 60_000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await fetchValue().catch((error) => ({ ok: false, value: String(error) }));
    if (last.ok) return last.value;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Timed out waiting for ${description}; last=${JSON.stringify(last?.value)}`);
}

async function fetchAgent(ctx, agentId) {
  return (await ctx.host().client.fetchAgent({ agentId }))?.agent ?? null;
}

/** The row's section and whether its status dot is red, per fixture agent; null when not listed. */
async function rowsOf(page) {
  const rows = {};
  for (const [name, agent] of Object.entries(agents)) {
    const row = page.locator(rowSelector(agent.id)).filter({ visible: true }).first();
    if ((await row.count()) === 0) {
      rows[name] = null;
      continue;
    }
    rows[name] = await row.evaluate((node) => {
      let section = null;
      for (const header of document.querySelectorAll(
        '[data-testid^="sidebar-agent-view-section-"]',
      )) {
        const id = header.getAttribute("data-testid");
        if (/-(title|chevron)$/.test(id)) continue;
        if (header.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) {
          section = id.replace("sidebar-agent-view-section-", "");
        }
      }
      const isRed = [...node.firstElementChild.querySelectorAll("*")].some((dot) => {
        const [r, g, b] = (getComputedStyle(dot).backgroundColor.match(/\d+/g) ?? []).map(Number);
        return r > 150 && g < 120 && b < 120;
      });
      return `${section}${isRed ? " red" : ""}`;
    });
  }
  return rows;
}

const EXPECTED = {
  cutOff: "running red",
  crashed: "running red",
  failed: "running red",
  finished: "recent",
  neverPrompted: "recent",
};

async function expectRows(ctx, expected, when) {
  const wanted = JSON.stringify(expected);
  return pollFor(async () => {
    const value = await rowsOf(ctx.page);
    return { ok: JSON.stringify(value) === wanted, value };
  }, `${when}: ${wanted}`);
}

async function openAgentsView(ctx) {
  const { page } = ctx;
  await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const toggle = page.locator('[data-testid="sidebar-view-toggle-agents"]');
  const menu = page.locator('[data-testid="menu-button"]').filter({ visible: true }).first();
  await toggle.filter({ visible: true }).or(menu).first().waitFor({ timeout: 30_000 });
  if (!(await toggle.isVisible())) await menu.click();
  await toggle.click({ timeout: 30_000 });
}

function supervisorPid(ctx) {
  return JSON.parse(readFileSync(path.join(ctx.host().home, "paseo.pid"), "utf8")).pid;
}

async function waitForDaemon(ctx) {
  const host = ctx.host();
  await waitForDaemonHealth({ homeDir: host.home, expectedPort: host.port, timeoutMs: 60_000 });
}

export const steps = [
  {
    id: "seed",
    label: "One agent mid-turn, one failed, one finished, one never prompted",
    narrate: "Four mock agents in different states.",
    async run(ctx) {
      const { client } = ctx.host();
      const create = async (title, model, message) => {
        const agent = await client.createAgent({
          provider: "mock",
          model,
          cwd: ctx.fixtureRepo,
          title,
        });
        if (message) await client.sendMessage(agent.id, message);
        return agent;
      };
      agents.cutOff = await create("Cut off by the stop", "five-minute-stream", "Stream.");
      agents.crashed = await create("Cut off by the crash", "five-minute-stream", null);
      agents.failed = await create(
        "Failed on its own",
        "five-minute-stream",
        "emit synthetic turn failure",
      );
      agents.finished = await create("Finished", "ten-second-stream", "Stream.");
      agents.neverPrompted = await create("Never prompted", "ten-second-stream", null);
      return pollFor(async () => {
        const value = [];
        for (const name of ["cutOff", "failed", "finished"]) {
          value.push((await fetchAgent(ctx, agents[name].id))?.bucket ?? null);
        }
        return { ok: value.join() === "running,needs_you,ready", value: value.join() };
      }, "running, needs_you, ready");
    },
  },
  {
    id: "stop",
    label: "Stop the daemon mid-turn and start it again, then kill it mid-turn",
    narrate: "A graceful stop cuts off one turn, a kill -9 of the worker another.",
    async run(ctx) {
      const host = ctx.host();
      const pid = supervisorPid(ctx);
      const { webUiDistDir } = JSON.parse(
        readFileSync(path.join(ctx.stack.runDir, "stack.json"), "utf8"),
      );
      process.kill(pid, "SIGTERM");
      await pollFor(async () => {
        try {
          process.kill(pid, 0);
          return { ok: false, value: "alive" };
        } catch {
          return { ok: true, value: "exited" };
        }
      }, "daemon exit");
      spawnDaemonHost({
        hostName: host.name,
        homeDir: host.home,
        port: host.port,
        password: ctx.password,
        webUiDistDir,
      });
      await waitForDaemon(ctx);
      await pollFor(async () => {
        await host.client.sendMessage(agents.crashed.id, "Stream.");
        return { ok: true, value: "sent" };
      }, "prompt after the restart");
      await pollFor(async () => {
        const bucket = (await fetchAgent(ctx, agents.crashed.id))?.bucket;
        return { ok: bucket === "running", value: bucket };
      }, "second agent running");
      const supervisor = supervisorPid(ctx);
      const worker = Number(
        execFileSync("ps", ["-o", "pid=", "--ppid", String(supervisor)], { encoding: "utf8" })
          .trim()
          .split("\n")[0],
      );
      process.kill(worker, "SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await waitForDaemon(ctx);
      return `stopped ${pid}, killed worker ${worker}`;
    },
  },
  {
    id: "listed",
    label: "All five are listed; the three with an unfinished turn are red",
    narrate: "Failed and cut-off agents are red at the top; the others are in Recent.",
    async run(ctx) {
      await openAgentsView(ctx);
      const rows = await expectRows(ctx, EXPECTED, "before opening");
      await ctx.shot("before-opening");
      return JSON.stringify(rows);
    },
  },
  {
    id: "opened",
    label: "Opening each one clears its attention and changes nothing in the list",
    narrate: "Every agent is opened; all of them stay, and stay red.",
    async run(ctx) {
      for (const agent of Object.values(agents)) {
        await ctx.page.locator(rowSelector(agent.id)).filter({ visible: true }).first().click();
        await pollFor(async () => {
          const value = (await fetchAgent(ctx, agent.id))?.requiresAttention;
          return { ok: value === false, value };
        }, `${agent.id} read`);
      }
      await ctx.page.waitForTimeout(2_000);
      const rows = await expectRows(ctx, EXPECTED, "after opening");
      await ctx.shot("after-opening");
      return JSON.stringify(rows);
    },
  },
  {
    id: "phone",
    label: "The same list at phone width after a reload",
    narrate: "Phone width shows the same rows.",
    async run(ctx) {
      const size = ctx.page.viewportSize();
      await ctx.page.setViewportSize({ width: 390, height: 844 });
      await openAgentsView(ctx);
      const rows = await expectRows(ctx, EXPECTED, "phone width");
      await ctx.shot("phone");
      await ctx.page.setViewportSize(size);
      return JSON.stringify(rows);
    },
  },
  {
    id: "continue",
    label: "A new turn ends the red state",
    narrate: "Prompting the cut-off agent makes it a running agent again.",
    async run(ctx) {
      await openAgentsView(ctx);
      await ctx.host().client.sendMessage(agents.cutOff.id, "Go on.");
      const rows = await expectRows(ctx, { ...EXPECTED, cutOff: "running" }, "after a prompt");
      await ctx.shot("continued");
      return JSON.stringify(rows);
    },
  },
  {
    id: "cleanup",
    label: "Archive the fixture agents (best effort)",
    narrate: "Cleaned up.",
    async run(ctx) {
      for (const agent of Object.values(agents)) {
        await ctx
          .host()
          .client.archiveAgent(agent.id)
          .catch(() => undefined);
      }
      return "cleanup done";
    },
  },
];
