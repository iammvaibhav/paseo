import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const meta = {
  name: "new-workspace-cross-host-picker",
  tier: "ui",
  hosts: 2,
  video: false,
  description:
    "New workspace lists every host's projects (one row per project and host, host on a second " +
    "line), has no host or Approach field, and starts its composer from the picked host's " +
    "daemon.composerDefaults, which a config reload changes live.",
};

const PROJECT_ROW = /^new-workspace-project-picker-option-/;
const DEFAULTS = {
  provider: "mock",
  model: "ten-second-stream",
  thinkingOptionId: "high",
  modeId: "approval-test",
};

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "ignore"] });
}

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "verify@paseo.dev"]);
  git(dir, ["config", "user.name", "Paseo Verify"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

async function openProject(client, dir, title) {
  const created = await client.createWorkspace({ source: { kind: "directory", path: dir }, title });
  if (!created.workspace) throw new Error(created.error ?? `could not open ${dir}`);
  return created.workspace;
}

/**
 * Writes daemon.composerDefaults into the host's config.json, as Flotilla does, then reloads.
 * The page is served by commander, so peer-b must also accept commander's origin: a mock daemon
 * allows only its own origin by default.
 */
async function applyComposerDefaults(host, defaults, pageOrigin) {
  const configPath = path.join(host.home, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const origin = new URL(pageOrigin);
  config.daemon = {
    ...config.daemon,
    composerDefaults: defaults,
    cors: {
      allowedOrigins: [origin.origin, `http://localhost:${origin.port}`],
    },
  };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return host.client.reloadDaemonConfig();
}

async function openNewWorkspace(page) {
  const button = page.getByTestId("sidebar-global-new-workspace");
  await button.waitFor({ state: "visible", timeout: 30_000 });
  await button.click();
  await page
    .getByTestId("new-workspace-project-picker-trigger")
    .waitFor({ state: "visible", timeout: 30_000 });
}

async function pickRow(page, { name, host }) {
  await page.getByTestId("new-workspace-project-picker-trigger").click();
  const row = page.getByTestId(PROJECT_ROW).filter({ hasText: name }).filter({ hasText: host });
  await row.first().waitFor({ state: "visible", timeout: 30_000 });
  await row.first().click();
}

/** The composer's model, thinking and mode button names, once the host's catalog has loaded. */
async function composerButtonNames(page) {
  const names = {};
  for (const [key, prefix] of [
    ["model", "Select model \\("],
    ["thinking", "Select thinking option \\("],
    ["mode", "Select agent mode \\("],
  ]) {
    const button = page
      .getByRole("button", { name: new RegExp(`^${prefix}(?!Loading)`) })
      .filter({ visible: true })
      .first();
    await button.waitFor({ state: "visible", timeout: 30_000 });
    names[key] = await button.getAttribute("aria-label");
  }
  return names;
}

export const steps = [
  {
    id: "seed-projects",
    label: "Open a shared project on both hosts and one project on each host",
    narrate: "The fixture repo is on both hosts; alpha is only on commander, zeta only on peer-b.",
    async run(ctx) {
      const commander = ctx.host("commander");
      const peer = ctx.host("peer-b");
      const root = path.join(commander.home, "..", `cross-host-picker-${ctx.stack.runId}`);
      const alpha = makeRepo(path.join(root, "alpha-only"));
      const zeta = makeRepo(path.join(root, "zeta-only"));
      await openProject(commander.client, ctx.fixtureRepo, "shared on commander");
      await openProject(peer.client, ctx.fixtureRepo, "shared on peer-b");
      await openProject(commander.client, alpha, "alpha");
      await openProject(peer.client, zeta, "zeta");
      return `projects opened under ${root}`;
    },
  },
  {
    id: "flotilla-defaults",
    label: "Give peer-b composer defaults through config.json and a reload",
    narrate: "peer-b's config.json gets daemon.composerDefaults; the reload applies it live.",
    async run(ctx) {
      const result = await applyComposerDefaults(
        ctx.host("peer-b"),
        DEFAULTS,
        ctx.host("commander").httpUrl,
      );
      ctx.expect(
        result.appliedPaths.includes("daemon.composerDefaults"),
        `reload applied daemon.composerDefaults (applied: ${result.appliedPaths.join(", ")})`,
      );
      ctx.expect(result.restartRequiredPaths.length === 0, "reload needs no restart");
      const config = await ctx.host("peer-b").client.getDaemonConfig();
      ctx.expect(
        JSON.stringify(config.config.composerDefaults) === JSON.stringify(DEFAULTS),
        `daemon config reports the defaults (got ${JSON.stringify(config.config.composerDefaults)})`,
      );
      return `applied ${result.appliedPaths.join(", ")}`;
    },
  },
  {
    id: "picker-rows",
    label: "The picker lists every host's projects with the host under the name",
    narrate: "The shared project has a row per host; alpha and zeta each have one.",
    async run(ctx) {
      const page = ctx.page;
      await page.goto(ctx.host("commander").httpUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      await openNewWorkspace(page);
      ctx.expect((await page.getByTestId("host-picker-trigger").count()) === 0, "no host field");
      ctx.expect(
        (await page.getByTestId("agent-mode-picker-trigger").count()) === 0,
        "no Approach field",
      );
      await page.getByTestId("new-workspace-project-picker-trigger").click();
      const rows = page.getByTestId(PROJECT_ROW);
      await rows.filter({ hasText: "zeta-only" }).first().waitFor({ timeout: 30_000 });
      await ctx.shot("after");
      const texts = await rows.allInnerTexts();
      const lines = texts.map((text) => text.split("\n").filter(Boolean));
      const has = (name, host) => lines.some((row) => row.includes(name) && row.includes(host));
      ctx.expect(has("fixture", "commander"), "fixture row on commander");
      ctx.expect(has("fixture", "peer-b"), "fixture row on peer-b");
      ctx.expect(has("alpha-only", "commander"), "alpha row on commander");
      ctx.expect(!has("alpha-only", "peer-b"), "no alpha row on peer-b");
      ctx.expect(has("zeta-only", "peer-b"), "zeta row on peer-b");
      ctx.expect(
        !texts.some((text) => /Scratch|New project/.test(text)),
        "no Scratch or New project rows",
      );
      await page.keyboard.press("Escape");
      return lines.map((row) => row.join(" | ")).join(" ; ");
    },
  },
  {
    id: "defaults-follow-host",
    label: "Picking peer-b's row starts the composer from peer-b's defaults",
    narrate: "The trigger names the host, and model, thinking and mode match peer-b's config.",
    async run(ctx) {
      const page = ctx.page;
      await pickRow(page, { name: "fixture", host: "peer-b" });
      const trigger = page.getByTestId("new-workspace-project-picker-trigger");
      await page.waitForFunction(
        (el) => el?.textContent?.includes("fixture · peer-b"),
        await trigger.elementHandle(),
        { timeout: 15_000 },
      );
      const names = await composerButtonNames(page);
      await ctx.shot("after");
      ctx.expect(names.model.includes("Ten second stream"), `model is peer-b's (${names.model})`);
      ctx.expect(names.thinking.includes("High"), `thinking is peer-b's (${names.thinking})`);
      ctx.expect(names.mode.includes("Approval"), `mode is peer-b's (${names.mode})`);

      // A pick in this composer must not carry over to the next one.
      await page
        .getByRole("button", { name: /^Select thinking option \(/ })
        .filter({ visible: true })
        .first()
        .click();
      await page
        .getByTestId("combobox-desktop-container")
        .getByText("Low", { exact: true })
        .click();
      await page
        .getByRole("button", { name: "Select thinking option (Low)" })
        .filter({ visible: true })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
      return `${JSON.stringify(names)}; then picked Low`;
    },
  },
  {
    id: "live-change",
    label: "A reloaded change reaches the next composer; the earlier pick does not",
    narrate:
      "Thinking switched to Medium in config.json shows up on the next New workspace, not the Low picked before.",
    async run(ctx) {
      const page = ctx.page;
      const result = await applyComposerDefaults(
        ctx.host("peer-b"),
        { ...DEFAULTS, thinkingOptionId: "medium" },
        ctx.host("commander").httpUrl,
      );
      ctx.expect(result.appliedPaths.includes("daemon.composerDefaults"), "reload applied");
      await page.goto(ctx.host("commander").httpUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      await openNewWorkspace(page);
      await pickRow(page, { name: "zeta-only", host: "peer-b" });
      const names = await composerButtonNames(page);
      await ctx.shot("after");
      ctx.expect(
        names.thinking.includes("Medium"),
        `thinking follows the reload (${names.thinking})`,
      );
      ctx.expect(names.model.includes("Ten second stream"), `model unchanged (${names.model})`);
      return JSON.stringify(names);
    },
  },
];
