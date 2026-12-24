import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const meta = {
  name: "archive-nested-repositories",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Archiving a worktree shaped like stackmod: submodules that only sit on another commit raise " +
    "no warning, and the app dialog, the CLI and fleet_archive_workspace all name the nested " +
    "repository that holds uncommitted files, unpushed commits or stashes. Deleting the project " +
    "refuses with the same list in all three and removes nothing; with force its worktrees go and " +
    "the main checkout stays.",
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const serverRequire = createRequire(path.join(REPO_ROOT, "packages/server/package.json"));
const importFromServer = (specifier) =>
  import(pathToFileURL(serverRequire.resolve(specifier)).href);

const CLIENT_NAME = "archive-check";
const TOKEN = randomBytes(24).toString("hex");
const EXPECTED = [
  "1 uncommitted file in portal will be deleted.",
  "1 commit in portal is on no remote and will be deleted.",
  "1 stash in portal will be deleted.",
  "1 uncommitted file in portal/app/core will be deleted.",
  "1 commit in tool is on no remote and will be deleted.",
];
const EXPECTED_DIALOG = [
  "1 uncommitted file in portal will be permanently deleted (1 added line)",
  "1 commit in portal is on no remote and will be permanently deleted",
  "1 stash in portal will be permanently deleted",
  "1 uncommitted file in portal/app/core will be permanently deleted (1 added line)",
  "1 commit in tool is on no remote and will be permanently deleted",
];

const GIT_SETTINGS = [
  "protocol.file.allow=always",
  "commit.gpgsign=false",
  "user.email=verify@paseo.dev",
  "user.name=Paseo Verify",
].flatMap((setting) => ["-c", setting]);

function git(cwd, ...args) {
  return execFileSync("git", [...GIT_SETTINGS, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runCli(ctx, ...args) {
  const { host } = new URL(ctx.host().httpUrl);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "packages/cli/bin/paseo"), "--host", host, ...args],
    { encoding: "utf8", env: { ...process.env, PASEO_PASSWORD: ctx.password ?? "" } },
  );
  return { status, output: `${stdout}${stderr}` };
}

/** Calls a fleet tool the way a bot does, with the client the "fleet" step registers. */
async function callFleetTool(ctx, name, args) {
  const { Client } = await importFromServer("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await importFromServer(
    "@modelcontextprotocol/sdk/client/streamableHttp.js",
  );
  const mcp = new Client({ name: CLIENT_NAME, version: "1.0.0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${ctx.host().httpUrl}/mcp/fleet`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }),
  );
  const result = await mcp.callTool({ name, arguments: args });
  await mcp.close();
  return JSON.stringify(result);
}

/** Clicks what asks for a confirmation, answers no, and returns what it said. */
async function dismissConfirmation(page, target) {
  const opened = page.waitForEvent("dialog", { timeout: 20_000 }).then(async (dialog) => {
    await dialog.dismiss();
    return dialog.message();
  });
  await target.click();
  return opened;
}

function expectLines(ctx, text, lines, where) {
  for (const line of lines) ctx.expect(text.includes(line), `"${line}" in ${where}: ${text}`);
}

function commitFile(cwd, file) {
  fs.writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", `Add ${file}`);
}

export const steps = [
  {
    id: "fixture",
    label: "Create a worktree workspace shaped like stackmod",
    narrate: "A worktree whose submodules moved to a newer commit than the parent pins.",
    async run(ctx) {
      const base = path.join(ctx.host().home, `archive-nested-${ctx.stack.runId}`);
      const origin = (name) => {
        const cwd = path.join(base, "origins", name);
        fs.mkdirSync(cwd, { recursive: true });
        git(cwd, "init", "-b", "main");
        commitFile(cwd, "README.md");
        return cwd;
      };
      const core = origin("core");
      const portal = origin("portal");
      git(portal, "submodule", "add", core, "app/core");
      git(portal, "commit", "-m", "Add core");
      const stackmod = origin("stackmod");
      git(stackmod, "submodule", "add", portal, "portal");
      git(stackmod, "commit", "-m", "Add portal");
      const main = path.join(base, "stackmod");
      git(base, "clone", "--recurse-submodules", stackmod, main);
      git(main, "config", "diff.ignoreSubmodules", "all");
      commitFile(portal, "newer.txt");

      ctx.core = core;
      ctx.main = main;
      ctx.createWorktree = async (slug) => {
        const created = await ctx.host().client.createWorkspace({
          source: { kind: "worktree", cwd: main, worktreeSlug: slug, baseBranch: "main" },
          title: slug,
        });
        ctx.expect(!created.error, `Workspace create failed: ${created.error}`);
        const worktree = created.workspace.workspaceDirectory;
        git(worktree, "submodule", "update", "--init", "--recursive");
        git(path.join(worktree, "portal"), "fetch", "origin");
        git(path.join(worktree, "portal"), "checkout", "origin/main");
        ctx.expect(
          git(worktree, "status", "--porcelain", "--ignore-submodules=none") !== "",
          "portal sits on another commit than its parent pins",
        );
        return created.workspace;
      };
      ctx.moved = await ctx.createWorktree("archive-moved-only");
      ctx.dirty = await ctx.createWorktree("archive-real-losses");
      return main;
    },
  },
  {
    id: "moved-only",
    label: "A worktree with moved submodules archives without a warning",
    narrate: "Submodules on another commit are not uncommitted files, so nothing blocks.",
    async run(ctx) {
      const { client } = ctx.host();
      const { results } = await client.inspectWorkspaceArchive([ctx.moved.id]);
      ctx.expect(
        results[0].warnings.length === 0,
        `No warnings, got ${JSON.stringify(results[0].warnings)}`,
      );
      const archived = await client.archiveWorkspace(ctx.moved.id);
      ctx.expect(!archived.error, `Archive failed: ${archived.error}`);
      ctx.expect(
        archived.removedDirectory && !fs.existsSync(ctx.moved.workspaceDirectory),
        `The worktree is deleted: ${JSON.stringify(archived)}`,
      );
      return "no warning, worktree deleted";
    },
  },
  {
    id: "daemon",
    label: "Every real loss is listed with its repository",
    narrate: "Files, a commit and a stash in nested repositories are each named.",
    async run(ctx) {
      const root = ctx.dirty.workspaceDirectory;
      const portal = path.join(root, "portal");
      const pinned = git(portal, "rev-parse", "HEAD");
      git(portal, "checkout", "-b", "unpushed");
      commitFile(portal, "unpushed.txt");
      git(portal, "checkout", pinned);
      fs.writeFileSync(path.join(portal, "README.md"), "stashed\n");
      git(portal, "stash");
      fs.appendFileSync(path.join(portal, "README.md"), "edited\n");
      fs.writeFileSync(path.join(portal, "app", "core", "draft.txt"), "draft\n");
      git(root, "clone", ctx.core, "tool");
      commitFile(path.join(root, "tool"), "unpushed.txt");
      const { results } = await ctx.host().client.inspectWorkspaceArchive([ctx.dirty.id]);
      const messages = results[0].warnings.map((warning) => warning.message);
      ctx.expect(
        JSON.stringify(messages) === JSON.stringify(EXPECTED),
        `Warnings: ${JSON.stringify(messages, null, 2)}`,
      );
      return messages.join(" ");
    },
  },
  {
    id: "cli",
    label: "paseo workspace archive lists the same losses",
    narrate: "The command stops with the same list.",
    async run(ctx) {
      const { output } = runCli(ctx, "workspace", "archive", ctx.dirty.id);
      expectLines(ctx, output, EXPECTED, "the command's answer");
      return output.trim();
    },
  },
  {
    id: "fleet",
    label: "fleet_archive_workspace refuses with the same list",
    narrate: "The fleet tool refuses and names every loss.",
    async run(ctx) {
      const { hashSync } = (await importFromServer("bcryptjs")).default;
      const configPath = path.join(ctx.host().home, "config.json");
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      config.daemon ??= {};
      config.daemon.mcp ??= {};
      config.daemon.mcp.remoteClients = [{ name: CLIENT_NAME, tokenHash: hashSync(TOKEN, 4) }];
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
      const answer = await callFleetTool(ctx, "fleet_archive_workspace", {
        workspaceId: ctx.dirty.id,
      });
      expectLines(ctx, answer, EXPECTED, "the tool's answer");
      ctx.expect(fs.existsSync(ctx.dirty.workspaceDirectory), "the worktree is still there");
      return answer;
    },
  },
  {
    id: "dialog",
    label: "The app's dialog names each repository",
    narrate: "The confirmation says which repository loses what.",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize({ width: 1400, height: 860 });
      const { serverId } = JSON.parse(
        await page
          .goto(ctx.host().httpUrl)
          .then(() => page.evaluate(() => localStorage.getItem("@paseo:daemon-registry"))),
      )[0];
      await page.goto(`${ctx.host().httpUrl}/h/${serverId}/workspace/${ctx.dirty.id}`);
      const row = `${serverId}:${ctx.dirty.id}`;
      await page.getByTestId(`sidebar-workspace-row-${row}`).hover({ timeout: 20_000 });
      const message = await dismissConfirmation(
        page,
        page.getByTestId(`sidebar-workspace-archive-button-${row}`),
      );
      expectLines(ctx, message, EXPECTED_DIALOG, "the dialog");
      ctx.expect(fs.existsSync(ctx.dirty.workspaceDirectory), "cancelling kept the worktree");
      return message;
    },
  },
  {
    id: "project-refused",
    label: "Deleting the project refuses with the same list and removes nothing",
    narrate: "The same list stops the whole project from being deleted.",
    async run(ctx) {
      const { page } = ctx;
      const { projectId } = ctx.dirty;
      ctx.clean = await ctx.createWorktree("archive-clean-and-deleted-first");
      const expectNothingRemoved = async (where) => {
        for (const { workspaceDirectory } of [ctx.clean, ctx.dirty]) {
          ctx.expect(fs.existsSync(workspaceDirectory), `${where} kept ${workspaceDirectory}`);
        }
        const { projects } = await ctx.host().client.listProjects();
        ctx.expect(
          projects.some((project) => project.projectId === projectId),
          `${where} kept the project`,
        );
      };

      const cli = runCli(ctx, "project", "delete", projectId);
      expectLines(ctx, cli.output, [...EXPECTED, "Nothing was changed."], "the command's answer");
      await expectNothingRemoved("the command");

      const fleet = await callFleetTool(ctx, "fleet_archive_project", { projectId });
      expectLines(ctx, fleet, [...EXPECTED, "nothing was archived"], "the tool's answer");
      await expectNothingRemoved("the fleet tool");

      await page
        .locator('[data-testid^="sidebar-project-row-"]')
        .filter({ hasText: "stackmod" })
        .click({ button: "right" });
      const remove = page.locator('[data-testid^="sidebar-project-menu-remove-"]');
      await remove.waitFor({ state: "visible", timeout: 20_000 });
      const dialog = await dismissConfirmation(page, remove);
      expectLines(ctx, dialog, EXPECTED_DIALOG, "the dialog");
      await expectNothingRemoved("cancelling");
      return dialog;
    },
  },
  {
    id: "project-deleted",
    label: "With force its worktrees go and the main checkout stays",
    narrate: "Once confirmed, the worktrees are deleted. The main checkout is not touched.",
    async run(ctx) {
      const { projectId } = ctx.dirty;
      const draft = path.join(ctx.main, "draft.txt");
      fs.writeFileSync(draft, "main checkout\n");
      const { status, output } = runCli(ctx, "project", "delete", projectId, "--force");
      ctx.expect(status === 0, `the command failed: ${output}`);
      for (const { workspaceDirectory } of [ctx.clean, ctx.dirty]) {
        ctx.expect(!fs.existsSync(workspaceDirectory), `${workspaceDirectory} is deleted`);
      }
      ctx.expect(fs.existsSync(draft), "the main checkout kept its uncommitted file");
      const { projects } = await ctx.host().client.listProjects();
      ctx.expect(
        !projects.some((project) => project.projectId === projectId),
        "the project is gone",
      );
      return "worktrees deleted, main checkout untouched";
    },
  },
];
