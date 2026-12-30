import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const meta = {
  name: "nested-repositories",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "In a workspace with a submodule, a submodule inside it and an unregistered clone, the Diff " +
    "tab picks the repository, commits land in it, every repository's pull request is listed, and " +
    "scrolling a long diff under the macOS glass theme leaves no earlier lines behind. Run with " +
    "PATH=scripts/verify/fixtures/fake-gh:$PATH to cover pull requests.",
};

const UI_TIMEOUT_MS = 20_000;

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "protocol.file.allow=always", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function commitFile(cwd, file, content, message) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-m", message);
}

function identify(cwd) {
  git(cwd, "config", "user.email", "verify@paseo.dev");
  git(cwd, "config", "user.name", "Paseo Verify");
}

/** Points a clone at GitHub for pull requests, without a fetch ever leaving the machine. */
function pointAtGitHub(cwd, name) {
  const local = git(cwd, "remote", "get-url", "origin");
  const url = `https://github.com/paseo-verify/${name}.git`;
  git(cwd, "remote", "set-url", "origin", url);
  git(cwd, "config", `url.${local}.insteadOf`, url);
}

const LONG_FILE = Array.from({ length: 851 }, (_, index) => {
  const indent = " ".repeat((index % 4) * 4);
  return index % 5 === 0
    ? `${indent}print(f"row ${index} ${"desired={svc['desiredCount']} running={svc['runningCount']} ".repeat(4)}")`
    : `${indent}value_${index} = resolve_target_group(${index})`;
}).join("\n");

export function buildFixture(base) {
  fs.mkdirSync(base, { recursive: true });
  const origin = (name) => {
    const cwd = path.join(base, "origins", name);
    fs.mkdirSync(cwd, { recursive: true });
    git(cwd, "init", "-b", "main");
    identify(cwd);
    commitFile(cwd, "README.md", `# ${name}\n`, `Create ${name}`);
    return cwd;
  };
  const core = origin("core");
  const portal = origin("portal");
  git(portal, "submodule", "add", core, "app/core");
  git(portal, "commit", "-m", "Add core");
  const metrics = origin("metrics");
  const agentPlatform = origin("agent-platform");
  const stackmod = origin("stackmod");
  git(stackmod, "submodule", "add", portal, "portal");
  git(stackmod, "submodule", "add", metrics, "metrics");
  git(stackmod, "commit", "-m", "Add submodules");

  const root = path.join(base, "stackmod");
  git(base, "clone", "--recurse-submodules", stackmod, root);
  git(root, "clone", agentPlatform, "agent-platform");
  const repos = {
    root,
    portal: path.join(root, "portal"),
    core: path.join(root, "portal", "app", "core"),
    metrics: path.join(root, "metrics"),
    agentPlatform: path.join(root, "agent-platform"),
  };
  for (const cwd of Object.values(repos)) identify(cwd);
  git(repos.metrics, "checkout", "main");
  git(root, "checkout", "-b", "pr-413-oncall-checks");
  commitFile(root, "notes.md", "notes\n", "Add oncall checks");
  git(repos.portal, "checkout", "-b", "pr-11258-oauth");
  commitFile(repos.portal, "oauth.py", "REFRESH = True\n", "Refresh OAuth tokens only when asked");
  git(repos.agentPlatform, "checkout", "-b", "pr-598-sign-in");
  commitFile(repos.agentPlatform, "gateway.py", "TOKEN = 1\n", "Add the sign-in token");
  pointAtGitHub(root, "stackmod");
  pointAtGitHub(repos.portal, "portal");
  pointAtGitHub(repos.agentPlatform, "agent-platform");

  fs.writeFileSync(path.join(root, "check-alb-target-5xx.py"), LONG_FILE);
  fs.writeFileSync(path.join(repos.portal, "views.py"), "def index():\n    return 1\n");
  fs.writeFileSync(path.join(repos.core, "README.md"), "# core\nedited in core\n");
  return repos;
}

async function openRepository(page, name) {
  await page.getByTestId("repository-picker-trigger").first().click();
  await page.getByTestId(`repository-option-${name}`).click();
  await page.waitForTimeout(1_200);
}

/** Text the canvas shows, as a count of glyph pixels, before and after a repaint from scratch. */
async function measureGhosting(page) {
  const count = () =>
    page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="git-diff-canvas"]');
      const scroll = document.querySelector('[data-testid="git-diff-scroll"]');
      const ratio = window.devicePixelRatio || 1;
      const top = (scroll.scrollTop - Number.parseFloat(canvas.style.top) + 40) * ratio;
      const height = (scroll.clientHeight - 80) * ratio;
      const { data } = canvas
        .getContext("2d")
        .getImageData(0, Math.round(top), canvas.width, Math.round(height));
      let ink = 0;
      for (let index = 3; index < data.length; index += 4) if (data[index] > 128) ink += 1;
      return ink;
    });
  const box = await page.getByTestId("git-diff-scroll").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  const shown = await count();
  // Hovering the file header repaints the whole canvas.
  await page.mouse.move(box.x + 60, box.y + 14);
  await page.waitForTimeout(300);
  const repainted = await count();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  return { shown, repainted, ratio: shown / Math.max(1, repainted) };
}

async function wheel(page, distance) {
  const box = await page.getByTestId("git-diff-scroll").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let moved = 0; moved < Math.abs(distance); moved += 120) {
    await page.mouse.wheel(0, Math.sign(distance) * 120);
    await page.waitForTimeout(25);
  }
  await page.waitForTimeout(200);
}

export const steps = [
  {
    id: "fixture",
    label: "Build a workspace shaped like stackmod",
    narrate: "A root with a submodule, a submodule inside it, and a clone nobody registered.",
    async run(ctx) {
      // The test exercises Git routing, not a machine's signed-in model or its availability.
      await ctx.host().client.patchDaemonConfig({
        metadataGeneration: { providers: [{ provider: "mock", model: "e2e-fast-stream" }] },
      });
      ctx.repos = buildFixture(path.join(ctx.host().home, `nested-${ctx.stack.runId}`));
      const created = await ctx.host().client.createWorkspace({
        source: { kind: "directory", path: ctx.repos.root },
        title: "nested-repositories",
      });
      ctx.expect(!created.error, `Workspace create failed: ${created.error}`);
      ctx.workspace = created.workspace;
      return ctx.repos.root;
    },
  },
  {
    id: "open-diff",
    label: "Open the Diff tab in the macOS glass theme",
    narrate: "The Diff tab opens on the workspace's own repository.",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize({ width: 1500, height: 900 });
      await page.addInitScript(() => {
        localStorage.setItem("@paseo:app-settings", JSON.stringify({ theme: "mono" }));
        const none = async () => null;
        window.paseoDesktop = {
          platform: "darwin",
          windowChromeMode: "native",
          invoke: async () => ({}),
          getPendingOpenProject: none,
          browser: {
            profilePartition: "persist:paseo-verify",
            registerAttachedBrowser: none,
            unregisterWorkspaceBrowser: none,
            setWorkspaceActiveBrowser: none,
            focus: async () => true,
            executeAutomationCommand: async () => ({}),
            setShortcutPolicy: none,
            clearProfile: none,
          },
          events: { on: () => () => {} },
          window: {},
          dialog: {},
          notification: {},
          opener: { openUrl: none },
          editor: {},
          webUtils: { getPathForFile: () => "" },
          menu: {},
          agentNavigation: { ready: none },
        };
      });
      const { serverId } = JSON.parse(
        await page
          .goto(ctx.host().httpUrl)
          .then(() => page.evaluate(() => localStorage.getItem("@paseo:daemon-registry"))),
      )[0];
      await page.goto(
        `${ctx.host().httpUrl}/h/${serverId}/workspace/${ctx.workspace.id}?open=working_diff`,
      );
      // The desktop window shows its vibrancy here; a plain page would show white.
      await page.addStyleTag({ content: "html, body { background: #1d1f21 !important; }" });
      await page
        .getByTestId("git-diff-canvas")
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_500);
      return "Diff tab open";
    },
  },
  {
    id: "scroll",
    label: "Scrolled lines replace the earlier ones",
    narrate: "Scrolling a long added file leaves nothing from the previous position.",
    async run(ctx) {
      const { page } = ctx;
      const readings = {};
      const measure = async (label) => {
        // Stop a little past each recenter, where kept pixels would show.
        let worst = 0;
        for (const [index, distance] of [900, 700, 700, -500, -700, 1_100].entries()) {
          await wheel(page, distance);
          if (index === 2) await ctx.shot(`scrolled-${label.replaceAll(/\W+/g, "-")}`);
          worst = Math.max(worst, (await measureGhosting(page)).ratio);
        }
        readings[label] = Number(worst.toFixed(2));
      };
      const toggle = async (name) => {
        await page.getByTestId(`changes-toggle-${name}`).first().click();
        await page.waitForTimeout(600);
      };
      await measure("unified, initial wrap");
      await toggle("wrap-lines");
      await measure("wrap toggled while scrolled");
      await toggle("layout");
      await measure("split");
      await toggle("wrap-lines");
      await measure("split, wrap toggled back");
      await toggle("layout");
      await page.setViewportSize({ width: 1180, height: 760 });
      await page.waitForTimeout(600);
      await measure("resized while scrolled");
      await toggle("collapse-all");
      await toggle("collapse-all");
      await measure("collapsed and expanded");
      await page.setViewportSize({ width: 1500, height: 900 });
      ctx.log(JSON.stringify(readings));
      for (const [label, ratio] of Object.entries(readings)) {
        ctx.expect(ratio < 1.05, `${label}: ${ratio}x the ink of a clean repaint`);
      }
      return JSON.stringify(readings);
    },
  },
  {
    id: "picker",
    label: "The Diff tab lists every repository and marks the changed ones",
    narrate: "The picker lists all repositories and shows which have changes.",
    async run(ctx) {
      const { page } = ctx;
      await page.getByTestId("repository-picker-trigger").first().click();
      await page.getByTestId("repository-option-portal/app/core").waitFor();
      await page.waitForTimeout(1_000);
      await ctx.shot("picker");
      const marked = await page
        .locator('[data-testid^="repository-changes-"]')
        .evaluateAll((nodes) =>
          nodes.map((node) => node.dataset.testid.replace("repository-changes-", "")).sort(),
        );
      ctx.expect(
        JSON.stringify(marked) ===
          JSON.stringify(["/", "agent-platform", "portal", "portal/app/core"]),
        `Marked repositories: ${JSON.stringify(marked)}`,
      );
      ctx.expect(
        (await page.getByTestId("repository-option-metrics").count()) === 1,
        "metrics is listed without a marker",
      );
      await page.keyboard.press("Escape");
      return marked.join(", ");
    },
  },
  {
    id: "switch",
    label: "Selecting a repository shows its diff",
    narrate: "Each kind of nested repository shows its own files.",
    async run(ctx) {
      const { page } = ctx;
      for (const [name, file] of [
        ["agent-platform", "gateway.py"],
        ["portal/app/core", "README.md"],
        ["portal", "views.py"],
      ]) {
        await openRepository(page, name);
        await page
          .locator(`[data-diff-header-path="${file}"]`)
          .waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
        await ctx.shot(`diff-${name.replaceAll("/", "-")}`);
      }
      await page
        .getByTestId("repository-picker-trigger")
        .first()
        .getByText("portal", { exact: true })
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      return "agent-platform, portal/app/core and portal show their own files";
    },
  },
  {
    id: "review",
    label: "A review comment stays with its repository",
    narrate: "A comment on portal does not show in the root's diff.",
    async run(ctx) {
      const { page } = ctx;
      const box = await page.getByTestId("git-diff-scroll").boundingBox();
      const header = await page.locator('[data-diff-header-path="views.py"]').boundingBox();
      const line = { x: box.x + 200, y: header.y + 30 + 18 + 9 };
      await page.mouse.move(line.x - 5, line.y);
      await page.mouse.move(line.x, line.y);
      await page.waitForTimeout(300);
      // The add button sits on the gutter's border, which `views.py` draws 28px in.
      await page.mouse.click(box.x + 28, line.y);
      await page.getByTestId("inline-review-editor-input").fill("Return the index page");
      await page.getByTestId("inline-review-editor-save").click();
      const feedback = page.getByText("Send feedback (1)");
      await feedback.waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("review-portal");
      await openRepository(page, "/");
      ctx.expect((await feedback.count()) === 0, "The comment on portal shows only in portal");
      await openRepository(page, "portal");
      await feedback.waitFor({ timeout: UI_TIMEOUT_MS });
      return "comment kept to portal";
    },
  },
  {
    id: "status",
    label: "An edit made elsewhere reaches the selected repository",
    narrate: "A file written in the submodule appears without a refresh.",
    async run(ctx) {
      fs.writeFileSync(path.join(ctx.repos.portal, "late.py"), "LATE = True\n");
      await ctx.page
        .locator('[data-diff-header-path="late.py"]')
        .waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
      return "late.py appeared";
    },
  },
  {
    id: "commit",
    label: "Commit acts on the selected repository only",
    narrate: "Committing lands in the submodule and leaves the root alone.",
    async run(ctx) {
      const rootHead = git(ctx.repos.root, "rev-parse", "HEAD");
      const portalHead = git(ctx.repos.portal, "rev-parse", "HEAD");
      // Git actions live in Changes now. Switching panels must retain the Diff tab's repository.
      const explorer = ctx.page.getByTestId("workspace-explorer-toggle").first();
      if ((await explorer.getAttribute("aria-expanded")) !== "true") await explorer.click();
      await ctx.page.getByTestId("workspace-tab-changes_tree").first().click();
      const changes = ctx.page.getByTestId("changes-tree-panel").first();
      await changes
        .getByTestId("repository-picker-trigger")
        .getByText("portal", { exact: true })
        .waitFor();
      await changes.getByTestId("changes-primary-cta").click();
      const deadline = Date.now() + 120_000;
      while (git(ctx.repos.portal, "rev-parse", "HEAD") === portalHead) {
        ctx.expect(
          Date.now() < deadline,
          "The Changes toolbar's Commit button committed in portal",
        );
        await ctx.page.waitForTimeout(500);
      }
      ctx.expect(git(ctx.repos.root, "rev-parse", "HEAD") === rootHead, "root stayed");
      return `portal moved to ${git(ctx.repos.portal, "log", "-1", "--format=%h")}, root did not`;
    },
  },
  {
    id: "commit-tab",
    label: "A nested repository's commit opens in its own tab",
    narrate: "The commit tab reads the commit from the submodule.",
    async run(ctx) {
      const { page } = ctx;
      const { pathname, origin } = new URL(page.url());
      const encode = (value) => Buffer.from(value).toString("base64url");
      const sha = git(ctx.repos.portal, "rev-parse", "HEAD");
      await page.goto(
        `${origin}${pathname}?open=${encodeURIComponent(`commit_diff:${encode(sha)}:${encode("portal")}`)}`,
      );
      await page.addStyleTag({ content: "html, body { background: #1d1f21 !important; }" });
      const panel = page.getByTestId("commit-diff-panel");
      await panel
        .locator('[data-diff-header-path="late.py"]')
        .waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
      return `commit ${sha.slice(0, 8)} shows late.py`;
    },
  },
  {
    id: "pull-requests",
    label: "Every repository's pull request is listed",
    narrate: "The pull request tab lists all three, labelled by repository.",
    async run(ctx) {
      if (!process.env.PATH.includes("fake-gh")) return "skipped: the fake gh is not on PATH";
      const { page } = ctx;
      const { pathname, origin } = new URL(page.url());
      await page.goto(`${origin}${pathname}?open=pull_request`);
      await page.addStyleTag({ content: "html, body { background: #1d1f21 !important; }" });
      const rows = page.locator('[data-testid^="repository-pull-request-"]');
      await page
        .getByTestId("repository-pull-request-agent-platform")
        .waitFor({ timeout: UI_TIMEOUT_MS });
      await page.getByTestId("repository-pull-request-portal").waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_000);
      await ctx.shot("pull-requests");
      const labels = await rows.evaluateAll((nodes) => nodes.map((node) => node.ariaLabel));
      ctx.expect(labels.length === 3, `Listed: ${JSON.stringify(labels)}`);
      for (const part of ["root #413", "portal #11258", "agent-platform #598"]) {
        ctx.expect(
          labels.some((label) => label.startsWith(part)),
          `${part} is listed in ${JSON.stringify(labels)}`,
        );
      }
      await page.getByTestId("repository-pull-request-agent-platform").click();
      await page.waitForTimeout(1_000);
      await ctx.shot("pull-request-agent-platform");
      return labels.join("; ");
    },
  },
];
