import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Drives the desktop build of the web app against a private code-server.
 *
 *   (cd packages/app && PASEO_WEB_PLATFORM=electron pnpm exec expo export --platform web \
 *     --output-dir /tmp/open-diff/web-ui)
 *   mkdir -p /tmp/open-diff/home
 *   HOME=/tmp/open-diff/home PASEO_VERIFY_WEB_UI_DIST=/tmp/open-diff/web-ui \
 *     PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" \
 *     PASEO_VERIFY_CODE_SERVER="$HOME/.local/bin/code-server" \
 *     node scripts/verify/run.mjs changes-open-diff --up --no-itsaplan --no-commander --no-code-server
 *
 * The throwaway HOME is not optional: the app opens the workspace file under the
 * daemon's home directory, and the live VS Code window has that same file open.
 * PASEO_VERIFY_BRIDGE_DIR runs another copy of the bridge (a red run).
 */
export const meta = {
  name: "changes-open-diff",
  tier: "ui",
  hosts: 1,
  description:
    "The Changes file menu opens Paseo's Diff tab, VS Code's diff, and VS Code's file editor, " +
    "and VS Code compares the same two versions as the sidebar.",
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BRIDGE_DIR =
  process.env.PASEO_VERIFY_BRIDGE_DIR ?? path.join(REPO_ROOT, "scripts/code-server/paseo-bridge");
const LIVE_BROKER = "/proxy/8766/";

const state = {};

function git(cwd, ...args) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Verify",
      "-c",
      "user.email=verify@paseo.local",
      "-c",
      "protocol.file.allow=always",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
}

function write(root, name, content) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), content);
}

function commitAll(root, message) {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
}

/** A marker line, then lines no other file has: git would pair similar files as a rename. */
const text = (marker, body = marker.split(" ")[0]) =>
  `${[marker, ...Array.from({ length: 40 }, (_, index) => `${body} ${index + 1}`)].join("\n")}\n`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** A repository on `feature`, forked from `main`, with one file per kind of change. */
function buildRepo(root) {
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-qb", "main");
  for (const name of ["committed", "both", "uncommitted", "deleted", "old-name"]) {
    write(root, `src/${name}.ts`, text(`${name} base`));
  }
  write(root, "src/removed-dir/only.ts", text("only base"));
  write(root, "src/pure-old.ts", text("pure"));
  write(root, "assets/pixel.png", PNG);
  write(root, "assets/data.bin", Buffer.from([0, 1, 2, 3]));
  commitAll(root, "base");
  git(root, "checkout", "-qb", "feature");
  write(root, "src/committed.ts", text("committed feature"));
  write(root, "src/both.ts", text("both feature"));
  write(root, "src/added.ts", text("added feature"));
  git(root, "rm", "-q", "src/deleted.ts", "src/removed-dir/only.ts");
  git(root, "mv", "src/old-name.ts", "src/new-name.ts");
  write(root, "src/new-name.ts", text("new-name feature", "old-name"));
  git(root, "mv", "src/pure-old.ts", "src/pure-new.ts");
  write(root, "assets/pixel.png", Buffer.concat([PNG, Buffer.from("x")]));
  write(root, "assets/data.bin", Buffer.from([0, 9, 9, 9]));
  commitAll(root, "feature");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function installBridge(extensionsDir) {
  const name = "paseo.paseo-bridge-0.1.0";
  const target = path.join(extensionsDir, name);
  fs.cpSync(BRIDGE_DIR, target, { recursive: true });
  fs.writeFileSync(
    path.join(extensionsDir, "extensions.json"),
    JSON.stringify([
      {
        identifier: { id: "paseo.paseo-bridge" },
        version: "0.1.0",
        location: { $mid: 1, path: target, scheme: "file" },
        relativeLocation: name,
      },
    ]),
  );
}

async function startCodeServer(home) {
  const root = path.join(home, "code-server");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
  fs.mkdirSync(path.join(root, "data/User"), { recursive: true });
  const settings = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "scripts/code-server/user-settings.json"), "utf8"),
  );
  // Two editors to read, however narrow the pane is.
  settings["diffEditor.useInlineViewWhenSpaceIsLimited"] = false;
  write(root, "data/User/settings.json", JSON.stringify(settings));
  installBridge(path.join(root, "extensions"));
  // As install.sh does on every host.
  write(home, ".paseo/vscode/root/.keep", "");
  write(
    home,
    ".paseo/vscode/paseo.code-workspace",
    JSON.stringify({ folders: [{ path: path.join(home, ".paseo/vscode/root") }], settings: {} }),
  );
  const port = await freePort();
  state.brokerPort = await freePort();
  const child = spawn(
    process.env.PASEO_VERIFY_CODE_SERVER ?? "code-server",
    [
      "--bind-addr",
      `127.0.0.1:${port}`,
      "--auth",
      "none",
      "--disable-telemetry",
      "--disable-update-check",
      "--disable-workspace-trust",
      "--config",
      path.join(root, "config.yaml"),
      "--user-data-dir",
      path.join(root, "data"),
      "--extensions-dir",
      path.join(root, "extensions"),
    ],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PASEO_BRIDGE_BROKER_PORT: String(state.brokerPort) },
    },
  );
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  process.once("exit", stop);
  state.codeServerUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const healthy = await fetch(`${state.codeServerUrl}/healthz`).then(
      (response) => response.ok,
      () => false,
    );
    if (healthy) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("code-server did not start");
}

/** Stands in for Electron: the desktop bridge, and `<webview>` as an iframe. */
async function installDesktopShim(page, codeServerUrl) {
  // The app addresses the fixed broker port, which on this host is the live one.
  const redirect = (value) => value.replaceAll(LIVE_BROKER, `/proxy/${state.brokerPort}/`);
  await page.context().route(`**${LIVE_BROKER}**`, (route) => route.abort());
  await page.exposeFunction("__guestExec", async (code) => {
    const frame = page.frames().find((entry) => entry.url().startsWith(codeServerUrl));
    if (!frame) throw new Error("no VS Code frame");
    return frame.evaluate(redirect(code));
  });
  await page.addInitScript((editorUrl) => {
    // Runs in every frame; only the app gets the desktop bridge.
    if (window !== window.top) return;
    const variant = sessionStorage.getItem("verify:variant");
    const hosts = JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]");
    for (const host of hosts)
      host.browserEditorUrl = variant === "no-vscode" ? undefined : editorUrl;
    localStorage.setItem("@paseo:daemon-registry", JSON.stringify(hosts));
    if (variant) {
      localStorage.setItem("@paseo:app-settings", JSON.stringify({ fileOpener: "paseo" }));
    }

    const createElement = document.createElement.bind(document);
    document.createElement = (tag, options) => {
      const element = createElement(tag, options);
      if (String(tag).toLowerCase() !== "webview") return element;
      element.innerHTML = '<iframe style="border:0;width:100%;height:100%"></iframe>';
      const frame = element.firstElementChild;
      // The app sets `src` as a property, which a plain element does not reflect.
      const navigate = (url) => {
        if (url?.startsWith("http")) frame.src = url;
      };
      Object.defineProperty(element, "src", { get: () => frame.src, set: navigate });
      frame.addEventListener("load", () => {
        if (!frame.src) return;
        const navigated = new Event("did-navigate");
        Object.assign(navigated, { url: frame.src, isMainFrame: true });
        element.dispatchEvent(navigated);
        element.dispatchEvent(new Event("dom-ready"));
        element.dispatchEvent(new Event("did-stop-loading"));
      });
      return Object.assign(element, {
        executeJavaScript: (code) => window.__guestExec(code),
        getURL: () => frame.src,
        getWebContentsId: () => 1,
        isLoading: () => false,
        canGoBack: () => false,
        canGoForward: () => false,
        loadURL: async (next) => navigate(next),
        reload: () => {
          navigate(`${frame.src}`);
        },
        stop: () => {},
        setZoomFactor: () => {},
      });
    };

    const asyncStub = () =>
      new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : async () => null) });
    window.paseoDesktop = {
      platform: "linux",
      windowChromeMode: "native",
      // Connect to the stack's daemon only; there is no bundled one to start.
      invoke: async (command) =>
        command.endsWith("_desktop_settings") ? { daemon: { manageBuiltInDaemon: false } } : {},
      getPendingOpenProject: async () => null,
      browser: new Proxy(
        { profilePartition: "persist:verify", registerAttachedBrowser: async () => {} },
        { get: (target, key) => target[key] ?? (async () => null) },
      ),
      browserEditor: {
        setInsecureOrigins: async () => ({ restartRequired: false }),
        getInsecureOrigins: async () => [],
      },
      events: { on: () => () => {} },
      window: {},
      dialog: asyncStub(),
      notification: {},
      opener: { openUrl: async () => {} },
      editor: {},
      webUtils: { getPathForFile: () => "" },
      menu: {},
      agentNavigation: { ready: async () => null },
    };
  }, codeServerUrl);
}

const row = (page, name) =>
  page
    .locator('[data-testid^="diff-tree-file-"][data-testid$="-toggle"]:visible')
    .filter({ has: page.getByText(name, { exact: true }) });

async function openMenu(page, name) {
  const target = row(page, name).first();
  await target.waitFor({ state: "visible", timeout: 20_000 });
  await target.click({ button: "right" });
  await page.locator('[data-testid$="-context-menu"]').last().waitFor({ state: "visible" });
}

async function menuLabels(page) {
  const menu = page.locator('[data-testid$="-context-menu"]').last();
  return (await menu.innerText()).split("\n").filter(Boolean);
}

async function choose(page, name, item) {
  await openMenu(page, name);
  await page.locator(`[data-testid$="-${item}"]`).last().click();
}

const vscode = (page) =>
  page.frames().find((frame) => frame.url().startsWith(state.codeServerUrl)) ?? null;

async function poll(read, accept, describe, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read().catch((error) => String(error));
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${describe}; last: ${JSON.stringify(last)}`);
}

/** What the VS Code window shows: its tabs, and the text on each side of an open diff. */
async function readEditor(page) {
  return vscode(page).evaluate(() => {
    const shown = (element) => element && element.getClientRects().length > 0;
    const lines = (selector) => {
      const editor = [...document.querySelectorAll(selector)].find(shown);
      if (!editor) return null;
      return [...editor.querySelectorAll(".view-line")]
        .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
        .map((line) => line.textContent.replaceAll("\u00a0", " "));
    };
    return {
      tabs: [...document.querySelectorAll(".tab .label-name")].map((tab) => tab.textContent),
      active: document.querySelector(".tab.active .label-name")?.textContent ?? null,
      original: lines(".monaco-diff-editor .editor.original"),
      modified: lines(".monaco-diff-editor .editor.modified"),
      changes: [
        ...document.querySelectorAll(
          ".monaco-diff-editor .line-insert, .monaco-diff-editor .line-delete",
        ),
      ].filter(shown).length,
      body: document.querySelector(".editor-group-container.active .editor-container")?.innerText,
    };
  });
}

/** A side of the diff shows a line starting with `start`; "" means that side is empty. */
function showsText(lines, start) {
  if (!lines) return false;
  return start ? lines.some((line) => line.startsWith(start)) : lines.every((line) => !line);
}

async function expectVsCodeDiff(page, title, accept) {
  return poll(
    () => readEditor(page),
    (editor) => editor.active === title && accept(editor),
    `VS Code should show "${title}"`,
  );
}

async function openChanges(page) {
  const workspace = page.locator(
    `[data-testid^="sidebar-workspace-row-"][data-testid$=":${state.workspaceId}"]`,
  );
  await workspace.click({ timeout: 60_000 });
  await page.locator('[data-testid="workspace-explorer-toggle"]:visible').first().waitFor();
  const sidebar = page.locator('[data-testid="workspace-explorer-sidebar"]:visible');
  if ((await sidebar.count()) === 0) {
    await page.locator('[data-testid="workspace-explorer-toggle"]:visible').first().click();
  }
  await sidebar.locator('[data-testid="workspace-tab-changes_tree"]').click();
  await row(page, "both.ts").first().waitFor({ timeout: 30_000 });
  await selectComparison(page, "all");
}

async function selectComparison(page, mode) {
  await page.locator('[data-testid="changes-diff-status-trigger"]:visible').first().click();
  await page.locator(`[data-testid="changes-diff-mode-${mode}"]`).last().click();
  await page.waitForTimeout(1000);
}

/** Picks a repository in one pane's picker; "/" is the workspace's own. */
async function selectRepository(pane, id) {
  await pane.getByTestId("repository-picker-trigger").first().click();
  await pane.page().getByTestId(`repository-option-${id}`).click();
}

const diffTab = (page) => page.locator('[data-testid="working-diff-panel"]:visible');

/** Waits for the Diff tab to scroll to a file under `src`; returns how far below the top it is. */
async function expectPaseoDiff(page, file, { within = 90 } = {}) {
  const panel = diffTab(page);
  await panel.waitFor({ state: "visible", timeout: 20_000 });
  const top = (await panel.boundingBox()).y;
  const box = await poll(
    () => panel.locator(`[aria-label^="src/${file},"]`).first().boundingBox({ timeout: 1_000 }),
    (value) => value && typeof value === "object" && value.y - top < within,
    `${file} should be in view in the Diff tab`,
  );
  return Math.round(box.y - top);
}

async function expectToast(page, message) {
  await poll(
    () => page.locator('[data-testid="app-toast"]').allInnerTexts(),
    (texts) => Array.isArray(texts) && texts.some((value) => value.includes(message)),
    `a toast should say "${message}"`,
    10_000,
  );
}

export const steps = [
  {
    id: "setup",
    label: "Private code-server, repository, and workspace",
    async run(ctx) {
      ctx.expect(
        os.homedir() !== os.userInfo().homedir,
        "HOME must be a throwaway directory, or this check would drive the live VS Code window",
      );
      await startCodeServer(os.homedir());
      const root = path.join(os.homedir(), `project-${ctx.stack.runId}`);
      buildRepo(root);
      const nestedSource = path.join(os.homedir(), `nested-${ctx.stack.runId}`);
      buildRepo(nestedSource);
      write(nestedSource, "src/nested-only.ts", text("nested-only feature"));
      commitAll(nestedSource, "a file the root does not have");
      // The clone's default branch, which is the nested repository's base.
      git(nestedSource, "checkout", "-q", "main");
      git(root, "submodule", "add", "-q", "-b", "main", nestedSource, "libs/nested");
      git(path.join(root, "libs/nested"), "checkout", "-q", "feature");
      commitAll(root, "nested");
      write(root, "src/both.ts", text("both working"));
      write(root, "src/uncommitted.ts", text("uncommitted working"));
      write(root, "src/untracked.ts", text("untracked working"));
      write(root, "src/large.txt", `${"0123456789abcdef".repeat(8)}\n`.repeat(500_000));
      state.root = root;
      const created = await ctx.host().client.createWorkspace({
        source: { kind: "directory", path: root },
        title: "open-diff",
      });
      ctx.expect(!created.error, `workspace: ${created.error}`);
      state.workspaceId = created.workspace.id;
      return `code-server ${state.codeServerUrl}, repo ${root}`;
    },
  },
  {
    id: "open-changes",
    label: "Changes shows All changes",
    async run(ctx) {
      const { page } = ctx;
      page.on("console", (message) => {
        if (message.text().startsWith("[paseo-bridge]")) ctx.log(message.text());
      });
      page.on("pageerror", (error) => ctx.log(`pageerror ${error.message}`));
      await installDesktopShim(page, state.codeServerUrl);
      await page.setViewportSize({ width: 1600, height: 900 });
      await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded" });
      await openChanges(page);
      await row(page, "committed.ts").first().waitFor({ timeout: 30_000 });
      await ctx.shot("changes");
    },
  },
  {
    id: "committed-file",
    label: "A committed file on All changes: VS Code's diff has the change",
    async run(ctx) {
      const { page } = ctx;
      // A plain click: VS Code's diff, as before.
      await row(page, "committed.ts").first().click();
      const editor = await poll(
        () => readEditor(page),
        (value) => value.original?.length > 0 && value.modified?.length > 0,
        "VS Code should open a diff",
        90_000,
      ).catch(async (error) => {
        await ctx.shot("no-vscode-diff");
        throw error;
      });
      await page.waitForTimeout(1500);
      await ctx.shot("committed-all");
      const settled = await readEditor(page);
      ctx.log(JSON.stringify({ ...settled, body: undefined }));
      ctx.expect(
        editor.original[0] === "committed base" && editor.modified[0] === "committed feature",
        `the sidebar compares main with the working tree; VS Code compares ` +
          `"${editor.original[0]}" with "${editor.modified[0]}" (${settled.changes} changed lines, ` +
          `tab "${settled.active}")`,
      );
      await expectVsCodeDiff(page, "committed.ts (diff vs main)", (value) => value.changes > 0);
    },
  },
  {
    id: "menu",
    label: "The menu, and file and diff side by side in VS Code",
    async run(ctx) {
      const { page } = ctx;
      await openMenu(page, "committed.ts");
      const labels = await menuLabels(page);
      await page.waitForTimeout(400);
      await ctx.shot("menu");
      await page.keyboard.press("Escape");
      for (const label of ["Open file", "Open diff", "Open diff in VS Code"]) {
        ctx.expect(labels.includes(label), `menu has "${label}": ${labels.join(", ")}`);
      }
      ctx.expect(!labels.includes("Open file in VS Code"), "Open file already goes to VS Code");
      await choose(page, "committed.ts", "open-file");
      await poll(
        () => readEditor(page),
        (editor) =>
          editor.active === "committed.ts" && editor.tabs.includes("committed.ts (diff vs main)"),
        "the file and its diff are separate tabs",
      );
      await page.waitForTimeout(800);
      await ctx.shot("file-and-diff-tabs");
      await choose(page, "committed.ts", "open-diff-in-vscode");
      const editor = await expectVsCodeDiff(page, "committed.ts (diff vs main)", () => true);
      ctx.expect(editor.tabs.length === 2, `the diff tab is reused: ${editor.tabs.join(", ")}`);
      return labels.join(" | ");
    },
  },
  {
    id: "vscode-cases",
    label: "Uncommitted on top, untracked, added, deleted, renamed, binary, large",
    async run(ctx) {
      const { page } = ctx;
      const cases = [
        ["both.ts", "both.ts (diff vs main)", "both base", "both working"],
        ["untracked.ts", "untracked.ts (added, diff vs main)", "", "untracked working"],
        ["added.ts", "added.ts (added, diff vs main)", "", "added feature"],
        ["deleted.ts", "deleted.ts (deleted, diff vs main)", "deleted ", ""],
        ["only.ts", "only.ts (deleted, diff vs main)", "only ", ""],
        [
          "new-name.ts",
          "old-name.ts → new-name.ts (diff vs main)",
          "old-name base",
          "new-name feature",
        ],
      ];
      for (const [file, title, original, modified] of cases) {
        await choose(page, file, "open-diff-in-vscode");
        await expectVsCodeDiff(
          page,
          title,
          (editor) => showsText(editor.original, original) && showsText(editor.modified, modified),
        );
        await page.waitForTimeout(500);
        await ctx.shot(`vscode-${file}`);
      }
      await choose(page, "pure-new.ts", "open-diff-in-vscode");
      await page.waitForTimeout(600);
      await ctx.shot("vscode-toast");
      await expectToast(page, "was only renamed from src/pure-old.ts");
      await ctx.shot("vscode-pure-rename");
      for (const [file, title] of [
        ["data.bin", "data.bin (diff vs main)"],
        ["pixel.png", "pixel.png (diff vs main)"],
        ["large.txt", "large.txt (added, diff vs main)"],
      ]) {
        const answered = page.waitForEvent("console", {
          predicate: (message) =>
            message.text().startsWith("[paseo-bridge] diff") && message.text().includes(file),
          timeout: 20_000,
        });
        await choose(page, file, "open-diff-in-vscode");
        await expectVsCodeDiff(page, title, () => true);
        const answer = (await answered).text();
        ctx.expect(answer.includes("ok=true"), answer);
        await page.waitForTimeout(3000);
        await ctx.shot(`vscode-${file}`);
        ctx.log(`${file}: ${(await readEditor(page)).body?.slice(0, 200)}`);
      }
      await openMenu(page, "deleted.ts");
      const labels = await menuLabels(page);
      await page.keyboard.press("Escape");
      ctx.expect(
        labels.includes("Open diff") && !labels.includes("Open file"),
        `a deleted file has a diff and no file: ${labels.join(", ")}`,
      );
    },
  },
  {
    id: "comparisons",
    label: "Uncommitted and Committed compare what they say",
    async run(ctx) {
      const { page } = ctx;
      await selectComparison(page, "uncommitted");
      await choose(page, "both.ts", "open-diff-in-vscode");
      await expectVsCodeDiff(
        page,
        "both.ts (diff vs HEAD)",
        ({ original, modified }) =>
          original?.[0] === "both feature" && modified?.[0] === "both working",
      );
      await ctx.shot("uncommitted");
      await selectComparison(page, "committed");
      await choose(page, "both.ts", "open-diff-in-vscode");
      await expectVsCodeDiff(
        page,
        "both.ts (committed diff vs main)",
        ({ original, modified }) =>
          original?.[0] === "both base" && modified?.[0] === "both feature",
      );
      await ctx.shot("committed");
      // The versions move on under an open diff: opening it again replaces that tab.
      git(state.root, "commit", "-qm", "more", "src/both.ts");
      await page.waitForTimeout(3000);
      await choose(page, "both.ts", "open-diff-in-vscode");
      const { tabs } = await expectVsCodeDiff(
        page,
        "both.ts (committed diff vs main)",
        ({ modified }) => modified?.[0] === "both working",
      );
      const same = tabs.filter((tab) => tab === "both.ts (committed diff vs main)");
      ctx.expect(same.length === 1, `one tab per comparison: ${tabs.join(", ")}`);
      await selectComparison(page, "all");
    },
  },
  {
    id: "paseo-diff-tab",
    label: "Open diff: Paseo's Diff tab at the file, reused",
    async run(ctx) {
      const { page } = ctx;
      const panel = page.locator('[data-testid="working-diff-panel"]');
      for (const name of ["new-name.ts", "both.ts", "new-name.ts"]) {
        await choose(page, name, "open-diff");
        ctx.log(`${name} header at +${await expectPaseoDiff(page, name)}px`);
        await page.waitForTimeout(500);
        await ctx.shot(`paseo-diff-${name}`);
      }
      const tabs = await page.locator('[data-testid^="workspace-tab-working_diff"]').count();
      ctx.log(`working_diff tab elements: ${tabs}`);
      // Fold the file, ask again: it opens expanded. A press here does not leave for VS Code.
      const header = panel.locator('[aria-label^="src/new-name.ts,"]').first();
      const box = await header.boundingBox();
      await page.mouse.click(box.x + 60, box.y + 12);
      await page.waitForTimeout(500);
      ctx.expect(await panel.isVisible(), "folding a file stays in the Diff tab");
      await ctx.shot("paseo-diff-folded");
      await choose(page, "new-name.ts", "open-diff");
      await page.waitForTimeout(1000);
      await ctx.shot("paseo-diff-reopened");
      const expanded = await panel
        .locator("[aria-expanded]")
        .evaluateAll((nodes) =>
          nodes
            .filter((node) => node.getAttribute("aria-label")?.startsWith("src/new-name.ts"))
            .map((node) => node.getAttribute("aria-expanded")),
        );
      ctx.expect(expanded.includes("true"), `new-name.ts is expanded: ${expanded}`);
    },
  },
  {
    id: "nested-repository",
    label: "The menu follows the picked repository, whichever pane it was picked in",
    async run(ctx) {
      const { page } = ctx;
      const sidebar = page.locator('[data-testid="workspace-explorer-sidebar"]:visible');
      const picked = () => diffTab(page).getByTestId("repository-picker-trigger").innerText();
      await selectRepository(sidebar, "libs/nested");
      await row(page, "nested-only.ts").first().waitFor({ timeout: 20_000 });
      await selectComparison(page, "all");
      await choose(page, "committed.ts", "open-diff-in-vscode");
      await expectVsCodeDiff(
        page,
        "committed.ts (diff vs main)",
        ({ original, modified, changes }) =>
          original?.[0] === "committed base" &&
          modified?.[0] === "committed feature" &&
          changes > 0,
      );
      await ctx.shot("nested-vscode");
      await choose(page, "nested-only.ts", "open-diff");
      await expectPaseoDiff(page, "nested-only.ts", { within: 600 });
      const nested = await picked();
      ctx.expect(nested.startsWith("libs/nested"), `the Diff tab shows libs/nested: ${nested}`);
      await page.waitForTimeout(500);
      await ctx.shot("nested-paseo-diff");
      await selectRepository(diffTab(page), "/");
      await choose(page, "uncommitted.ts", "open-diff");
      await expectPaseoDiff(page, "uncommitted.ts", { within: 600 });
      const root = await picked();
      ctx.expect(root.startsWith("root"), `the Diff tab shows the root: ${root}`);
      await page.waitForTimeout(500);
      await ctx.shot("root-paseo-diff");
      return "picked in the sidebar, then in the Diff tab";
    },
  },
  {
    id: "vscode-closed",
    label: "VS Code's tab closed: the menu opens it again on the diff",
    async run(ctx) {
      const { page } = ctx;
      const tab = page.locator('[data-testid^="workspace-tab-browser_"]:visible').first();
      await tab.click({ button: "middle" });
      await poll(
        () => page.locator('[data-testid^="workspace-tab-browser_"]:visible').count(),
        (count) => count === 0,
        "the VS Code tab closes",
      );
      await choose(page, "committed.ts", "open-diff-in-vscode");
      await expectVsCodeDiff(page, "committed.ts (diff vs main)", ({ changes }) => changes > 0);
      await tab.waitFor({ state: "visible" });
      await ctx.shot("vscode-reopened");
    },
  },
  {
    id: "other-openers",
    label: "File opener Paseo adds Open file in VS Code; no VS Code URL hides the VS Code items",
    async run(ctx) {
      const { page } = ctx;
      const reload = async (variant) => {
        await page.evaluate((value) => sessionStorage.setItem("verify:variant", value), variant);
        await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded" });
        await openChanges(page);
      };
      await reload("paseo-opener");
      await openMenu(page, "committed.ts");
      const withVsCode = await menuLabels(page);
      await page.waitForTimeout(400);
      await ctx.shot("menu-paseo-opener");
      await page.keyboard.press("Escape");
      ctx.expect(
        withVsCode.includes("Open file in VS Code") && withVsCode.includes("Open diff in VS Code"),
        `both VS Code items: ${withVsCode.join(", ")}`,
      );
      await choose(page, "committed.ts", "open-file-in-vscode");
      await poll(
        () => readEditor(page),
        (editor) => editor.active === "committed.ts",
        "the file opens in VS Code",
        60_000,
      );
      // A plain click stays in Paseo.
      await row(page, "both.ts").first().click();
      await page.locator('[data-testid="working-diff-panel"]:visible').waitFor();
      await reload("no-vscode");
      await openMenu(page, "committed.ts");
      const without = await menuLabels(page);
      await page.waitForTimeout(400);
      await ctx.shot("menu-no-vscode");
      ctx.expect(
        without.includes("Open diff") && !without.some((label) => label.includes("VS Code")),
        `no VS Code items: ${without.join(", ")}`,
      );
      return `${withVsCode.join(" | ")} // ${without.join(" | ")}`;
    },
  },
];
