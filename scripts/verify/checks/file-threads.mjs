import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Drives the Paseo web app and a private code-server side by side on one daemon:
 *
 *   (cd packages/app && pnpm exec expo export --platform web --output-dir /tmp/web-ui)
 *   PASEO_VERIFY_WEB_UI_DIST=/tmp/web-ui \
 *     node scripts/verify/run.mjs file-threads --up --no-itsaplan --no-code-server
 */
export const meta = {
  name: "file-threads",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "A comment thread on a file line, started in Paseo or VS Code Web, is answered by the agent " +
    "in place and shows live in both: nested repositories, diffs, files outside the workspace, " +
    "follow-ups, resolve, and lines that move or change.",
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BRIDGE_DIR =
  process.env.PASEO_VERIFY_BRIDGE_DIR ?? path.join(REPO_ROOT, "scripts/code-server/paseo-bridge");
const UI_TIMEOUT_MS = 20_000;
const REPLY_TIMEOUT_MS = 120_000;
const JUST_ANSWER = "Answer in one short sentence.";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Verify", "-c", "user.email=verify@paseo.dev", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
}

function repository(cwd, files) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-qb", "main");
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(cwd, name), content);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "Create");
}

const PRICING = [
  "TAX = 0.18",
  "",
  "",
  "def total(items):",
  "    subtotal = sum(items)",
  "    return subtotal * (1 + TAX)",
  "",
].join("\n");

const PLAN = [
  "---",
  "owner: ops",
  "---",
  "# Rollout plan",
  "",
  "Ship **two** hosts on [Monday](https://example.com/on/monday), then",
  "the rest of the hosts on Thursday.",
  "",
  // Long enough to scroll.
  ...Array.from({ length: 40 }, (_, index) => `Host group ${index + 1} follows.\n`),
  "- Check the dashboards",
  "- Tell support",
  "",
].join("\n");
const SUPPORT_LINE = PLAN.split("\n").indexOf("- Tell support") + 1;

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

/** A code-server of this check's own, with this checkout's bridge and the stack's daemon. */
async function startCodeServer(paseoHome, root) {
  const extensions = path.join(root, "extensions");
  const bridge = path.join(extensions, "paseo.paseo-bridge-0.1.0");
  fs.mkdirSync(path.join(root, "data/User"), { recursive: true });
  fs.cpSync(BRIDGE_DIR, bridge, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "scripts/code-server/user-settings.json"),
    path.join(root, "data/User/settings.json"),
  );
  fs.writeFileSync(
    path.join(extensions, "extensions.json"),
    JSON.stringify([
      {
        identifier: { id: "paseo.paseo-bridge" },
        version: "0.1.0",
        location: { $mid: 1, path: bridge, scheme: "file" },
        relativeLocation: path.basename(bridge),
      },
    ]),
  );
  const [port, brokerPort] = [await freePort(), await freePort()];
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
      extensions,
    ],
    {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        PASEO_HOME: paseoHome,
        PASEO_BRIDGE_BROKER_PORT: String(brokerPort),
      },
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
  const url = `http://127.0.0.1:${port}`;
  await poll(
    () => fetch(`${url}/healthz`).then((response) => response.ok),
    (ok) => ok === true,
    "code-server did not start",
  );
  return { url, brokerPort, stop };
}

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

const state = {};

async function openInVsCode(file, extra = {}) {
  const response = await poll(
    async () => {
      const answer = await fetch(`http://127.0.0.1:${state.editor.brokerPort}/broker/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: file, folder: state.root, ...extra }),
      });
      return answer.json();
    },
    (answer) => answer.ok === true,
    `VS Code did not open ${file}`,
  );
  await state.vscode.waitForTimeout(800);
  return response;
}

/** Where VS Code draws the comment glyph of the line that contains `lineText`. */
async function commentGlyph(lineText, scope) {
  const { vscode } = state;
  const line = vscode.locator(`${scope} .view-line`).filter({ hasText: lineText }).last();
  await line.waitFor({ timeout: UI_TIMEOUT_MS });
  const box = await line.boundingBox();
  const lefts = await vscode
    .locator(`${scope} .comment-range-glyph`)
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
  const x = Math.max(...lefts.filter((left) => left > 0 && left < box.x)) + 6;
  await vscode.mouse.move(box.x + 60, box.y + 9);
  await vscode.mouse.move(x, box.y + 9, { steps: 4 });
  await vscode.waitForTimeout(250);
  return { x, y: box.y + 9 };
}

const vscodeThread = (text) =>
  state.vscode.locator(".review-widget:visible").filter({ hasText: text }).last();

async function expandVsCodeThread(lineText, text, scope = ".editor-instance") {
  const thread = vscodeThread(text);
  if (await thread.isVisible().catch(() => false)) return thread;
  await state.vscode
    .locator(`${scope} [class*="comment-thread"]`)
    .first()
    .waitFor({ timeout: UI_TIMEOUT_MS });
  const glyph = await commentGlyph(lineText, scope);
  await state.vscode.mouse.click(glyph.x, glyph.y);
  await thread.waitFor({ timeout: UI_TIMEOUT_MS });
  return thread;
}

/** Presses the `+` in the gutter of a line, types, and sends to the named agent. */
async function commentInVsCode(ctx, { lineText, body, agent, shot, scope = ".editor-instance" }) {
  const { vscode } = state;
  const glyph = await commentGlyph(lineText, scope);
  if (shot) await shotVsCode(ctx, `${shot}-add`);
  await vscode.mouse.click(glyph.x, glyph.y);
  const form = vscode.locator(".review-widget:visible .comment-form").last();
  await form.waitFor({ timeout: UI_TIMEOUT_MS });
  await vscode.waitForTimeout(500);
  await vscode.keyboard.type(body);
  if (shot) await shotVsCode(ctx, `${shot}-new`);
  await vscode
    .locator(".review-widget:visible")
    .getByRole("button", { name: /^Send\b/ })
    .last()
    .click();
  const choice = vscode.locator(".quick-input-list .monaco-list-row").filter({ hasText: agent });
  await choice.waitFor({ timeout: UI_TIMEOUT_MS });
  if (shot) await shotVsCode(ctx, `${shot}-agent`);
  await choice.click();
}

async function replyInVsCode(thread, body) {
  const { vscode } = state;
  await thread.locator(".review-thread-reply-button").click();
  await vscode.waitForTimeout(400);
  await vscode.keyboard.type(body);
  await thread.getByRole("button", { name: /^Send\b/ }).click();
}

async function shotVsCode(ctx, label) {
  const shots = path.join(ctx.stack.artifactsDir, "shots");
  await state.vscode.screenshot({ path: path.join(shots, `file-threads-${label}.png`) });
}

const threads = async (ctx) =>
  (await ctx.host().client.docThreadsRequest("doc_threads.list.request", { cwd: state.root }))
    .threads;

/** The thread that starts with `body`, once the agent has the last word in it. */
const answered = (ctx, body, messages = 2) =>
  poll(
    async () => (await threads(ctx)).find((thread) => thread.messages[0].body === body),
    (thread) => thread?.messages?.length === messages && thread.messages.at(-1).author === "agent",
    `No answer to "${body}"`,
    REPLY_TIMEOUT_MS,
  );

const editorLine = (page, text) => page.locator(".cm-line").filter({ hasText: text }).first();

/** Selects a text of the page or frame, as dragging over it does. */
const selectText = (frame, wanted) =>
  frame.evaluate((text) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.data.indexOf(text);
      if (start < 0 || !node.parentElement.checkVisibility()) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    throw new Error(`"${text}" is not shown`);
  }, wanted);

/** The page of the extension's Markdown preview, two frames deep. */
const vscodePreview = () =>
  poll(
    async () => {
      for (const frame of state.vscode.frames()) {
        if (await frame.locator(".paseo-start").count()) return frame;
      }
      return null;
    },
    (frame) => frame !== null && typeof frame !== "string",
    "VS Code's Markdown preview did not open",
  );

async function openInPaseo(ctx, file) {
  await ctx.page.goto(
    `${state.workspaceUrl}?open=${encodeURIComponent(`file:${Buffer.from(file).toString("base64url")}`)}`,
  );
}

export const steps = [
  {
    id: "fixture",
    label: "Two agents on a repository with a nested one",
    narrate: "A workspace with a nested repository, a file outside it, and two agents.",
    async run(ctx) {
      const base = path.join(fs.realpathSync(ctx.host().home), `threads-${ctx.stack.runId}`);
      state.root = path.join(base, "shop");
      state.outside = path.join(base, "notes.txt");
      repository(state.root, { "pricing.py": PRICING.replace("0.18", "0.12"), "plan.md": PLAN });
      const catalog = path.join(state.root, "catalog");
      repository(catalog, { "stock.py": "LIMIT = 30\nRESERVE = 5\n" });
      fs.writeFileSync(path.join(catalog, "stock.py"), "LIMIT = 40\nRESERVE = 5\n");
      git(catalog, "commit", "-qam", "Raise the limit");
      fs.writeFileSync(path.join(state.root, "pricing.py"), PRICING);
      fs.writeFileSync(state.outside, "rollout: 25 percent on Monday\n");
      const { client } = ctx.host();
      const created = await client.createWorkspace({
        source: { kind: "directory", path: state.root },
        title: "shop",
      });
      ctx.expect(!created.error, `Workspace create failed: ${created.error}`);
      const model = (ctx.stack.commanderModel ?? "").replace(/^omp\//, "");
      ctx.expect(Boolean(model), "stack resolved an omp task model");
      const agent = (title) =>
        client.createAgent({
          provider: "omp",
          model,
          cwd: state.root,
          workspaceId: created.workspace.id,
          title,
        });
      state.catalogAgent = (await agent("Catalog agent")).id;
      state.pricingAgent = (await agent("Pricing agent")).id;
      state.workspaceId = created.workspace.id;
      return state.root;
    },
  },
  {
    id: "open",
    label: "Open the file in Paseo and VS Code Web",
    narrate: "Paseo's file viewer and VS Code Web show the same file.",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize({ width: 1180, height: 760 });
      await page.goto(ctx.host().httpUrl);
      const registry = await page.waitForFunction(() =>
        localStorage.getItem("@paseo:daemon-registry"),
      );
      const [{ serverId }] = JSON.parse(await registry.jsonValue());
      state.workspaceUrl = `${ctx.host().httpUrl}/h/${serverId}/workspace/${state.workspaceId}`;
      state.editor = await startCodeServer(ctx.host().home, path.join(ctx.host().home, "code"));
      state.vscode = await page.context().newPage();
      await state.vscode.setViewportSize({ width: 1180, height: 760 });
      await state.vscode.goto(`${state.editor.url}/?folder=${encodeURIComponent(state.root)}`);
      await openInVsCode(path.join(state.root, "pricing.py"));
      await openInPaseo(ctx, "pricing.py");
      await editorLine(page, "return subtotal").waitFor({ timeout: UI_TIMEOUT_MS });
      return "open in both";
    },
  },
  {
    id: "paseo-start",
    label: "A thread started in Paseo is answered in place, in both",
    narrate: "The + next to a line starts a thread; the agent's answer appears under it.",
    async run(ctx) {
      const { page } = ctx;
      await page.bringToFront();
      const add = page.getByTestId("file-thread-add");
      // A pointer that already rests there when the threads connect gets no button until it moves.
      await poll(
        async () => {
          await page.mouse.move(0, 0);
          await editorLine(page, "return subtotal").hover();
          return await add.isVisible();
        },
        Boolean,
        "No + next to the hovered line",
      );
      await ctx.shot("paseo-add");
      await add.click();
      await page.getByTestId("file-thread-recipient").click();
      await page.getByTestId(`file-thread-recipient-${state.pricingAgent}`).click();
      state.first = `Why 1 + TAX? ${JUST_ANSWER}`;
      await page.getByTestId("file-thread-new").getByTestId("thread-input").fill(state.first);
      await ctx.shot("paseo-new");
      await page.getByTestId("file-thread-new").getByTestId("thread-send").click();
      await page.getByTestId("thread-waiting").waitFor({ timeout: UI_TIMEOUT_MS });
      const thread = await answered(ctx, state.first);
      ctx.expect(thread.agentId === state.pricingAgent, "The picked agent got the comment");
      ctx.expect(thread.placement.startLine === 6, `Placed at ${thread.placement.startLine}`);
      await page.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("paseo-answer");
      await state.vscode.bringToFront();
      const view = await expandVsCodeThread("return subtotal", "Why 1 + TAX?");
      await view.getByText("Pricing agent").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await shotVsCode(ctx, "vscode-same-thread");
      return thread.messages.at(-1).body;
    },
  },
  {
    id: "vscode-reply",
    label: "A follow-up from VS Code continues the thread, live in Paseo",
    narrate: "The follow-up typed in VS Code and its answer show in Paseo without a reload.",
    async run(ctx) {
      const body = `And without tax? ${JUST_ANSWER}`;
      await replyInVsCode(vscodeThread("Why 1 + TAX?"), body);
      const thread = await answered(ctx, state.first, 4);
      ctx.expect(thread.messages[2].body === body, "The follow-up is in the same thread");
      await ctx.page.bringToFront();
      await poll(
        () => ctx.page.getByTestId("thread-message-agent").count(),
        (count) => count === 2,
        "Paseo did not show the second answer",
      );
      await ctx.shot("paseo-follow-up");
      await state.vscode.bringToFront();
      await poll(
        () => vscodeThread("Why 1 + TAX?").locator(".review-comment").count(),
        (count) => count === 4,
        "VS Code did not show the second answer",
      );
      await shotVsCode(ctx, "vscode-follow-up");
      return thread.messages[3].body;
    },
  },
  {
    id: "vscode-start",
    label: "A thread started in VS Code on a nested repository's file goes to the picked agent",
    narrate: "The + in VS Code's gutter starts a thread and asks which agent answers.",
    async run(ctx) {
      await openInVsCode(path.join(state.root, "catalog/stock.py"));
      const body = `What unit is LIMIT probably in? ${JUST_ANSWER}`;
      await commentInVsCode(ctx, {
        lineText: "LIMIT = 40",
        body,
        agent: "Catalog agent",
        shot: "vscode-start",
      });
      const thread = await answered(ctx, body);
      ctx.expect(thread.agentId === state.catalogAgent, "The picked agent got the comment");
      ctx.expect(thread.path === "catalog/stock.py", `Thread path ${thread.path}`);
      await poll(
        () => vscodeThread(body).locator(".review-comment").count(),
        (count) => count === 2,
        "VS Code did not show the answer",
      );
      ctx.expect(
        (await state.vscode.locator(".review-widget:visible").count()) === 1,
        "The new thread shows once",
      );
      await shotVsCode(ctx, "vscode-start-answer");
      await ctx.page.bringToFront();
      await openInPaseo(ctx, "catalog/stock.py");
      await ctx.page.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      await state.vscode.bringToFront();
      return thread.messages[1].body;
    },
  },
  {
    id: "diff",
    label: "VS Code's diff editor shows the thread on its new side and takes one",
    narrate: "The same threads show in the diff.",
    async run(ctx) {
      await openInVsCode(path.join(state.root, "pricing.py"), { mode: "diff" });
      const modified = ".monaco-diff-editor .editor.modified";
      await expandVsCodeThread("return subtotal", "Why 1 + TAX?", modified);
      ctx.expect(
        (await state.vscode
          .locator(".monaco-diff-editor .editor.original .comment-range-glyph")
          .count()) === 0,
        "The old side takes no comments",
      );
      const body = `Was TAX lower before? ${JUST_ANSWER}`;
      await commentInVsCode(ctx, {
        lineText: "TAX = 0.18",
        body,
        agent: "Pricing agent",
        scope: modified,
      });
      const thread = await answered(ctx, body);
      ctx.expect(thread.path === "pricing.py", `Thread path ${thread.path}`);
      await state.vscode.waitForTimeout(1_000);
      await shotVsCode(ctx, "vscode-diff");
      // Both sides of a committed diff are read-only revisions, not the file.
      await openInVsCode(path.join(state.root, "catalog/stock.py"), {
        mode: "diff",
        baseRef: "HEAD~1",
      });
      await expandVsCodeThread("LIMIT = 40", "What unit is LIMIT", modified);
      await shotVsCode(ctx, "vscode-committed-diff");
      return thread.messages[1].body;
    },
  },
  {
    id: "outside",
    label: "A file outside the workspace takes a thread",
    narrate: "A note next to the repository gets a thread too.",
    async run(ctx) {
      await openInVsCode(state.outside);
      const body = `Which day is the rollout? ${JUST_ANSWER}`;
      await commentInVsCode(ctx, { lineText: "rollout", body, agent: "Catalog agent" });
      const thread = await answered(ctx, body);
      ctx.expect(path.isAbsolute(thread.path), `Thread path ${thread.path}`);
      ctx.expect(!thread.placement.outdated, "The thread is at its line");
      await ctx.page.bringToFront();
      await openInPaseo(ctx, state.outside);
      await ctx.page.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      return thread.messages[1].body;
    },
  },
  {
    id: "moved",
    label: "Threads follow their lines, and say so when the lines changed",
    narrate: "Lines added above move the threads; editing the commented line marks it outdated.",
    async run(ctx) {
      const { page } = ctx;
      await openInPaseo(ctx, "pricing.py");
      await page.getByTestId("thread-message-agent").first().waitFor();
      const file = path.join(state.root, "pricing.py");
      fs.writeFileSync(file, `# Prices are net.\n\n${PRICING.replace("TAX = 0.18", "TAX = 0.2")}`);
      const placed = await poll(
        async () =>
          Object.fromEntries(
            (await threads(ctx))
              .filter((thread) => thread.path === "pricing.py")
              .map((thread) => [thread.anchor.startLine, thread.placement]),
          ),
        (placements) => placements[1]?.outdated === true,
        "The edited line's thread is not outdated",
      );
      ctx.expect(
        placed[6].startLine === 8 && !placed[6].outdated,
        `The moved thread: ${JSON.stringify(placed[6])}`,
      );
      await page.getByTestId("file-thread-outdated").waitFor({ timeout: UI_TIMEOUT_MS });
      // The thread sits right under the line it is about, wherever that line went.
      const under = await poll(
        () =>
          page.evaluate(() => {
            const thread = [...document.querySelectorAll(".cm-paseo-comment")].find((node) =>
              node.textContent.includes("Why 1 + TAX?"),
            );
            return thread?.previousElementSibling?.textContent;
          }),
        (text) => text?.includes("return subtotal"),
        "Paseo's thread is not under its line",
      );
      await page.waitForTimeout(500);
      await ctx.shot("paseo-moved-outdated");
      ctx.expect(placed[1].startLine === 3, `The edited thread: ${JSON.stringify(placed[1])}`);
      await state.vscode.bringToFront();
      await openInVsCode(file);
      await expandVsCodeThread("return subtotal", "Why 1 + TAX?");
      await shotVsCode(ctx, "vscode-moved");
      return `under "${under.trim()}"`;
    },
  },
  {
    id: "resolve",
    label: "Resolving in VS Code hides the thread in Paseo; reopening in Paseo brings it back",
    narrate: "Resolve in one place shows in the other.",
    async run(ctx) {
      const { page } = ctx;
      const view = vscodeThread("Why 1 + TAX?");
      await view.getByRole("button", { name: "Close Thread" }).first().click();
      await poll(
        async () => (await threads(ctx)).find((item) => item.messages[0].body === state.first),
        (thread) => thread?.status === "resolved",
        "The thread was not resolved",
      );
      await page.bringToFront();
      await page
        .locator(".cm-paseo-comment")
        .filter({ hasText: "Why 1 + TAX?" })
        .waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      await page.getByTestId("file-thread-menu").click();
      await page.waitForTimeout(300);
      await ctx.shot("paseo-menu");
      await page.locator('[data-testid^="file-thread-option-"]').last().click();
      const thread = page.locator(".cm-paseo-comment").filter({ hasText: "Why 1 + TAX?" });
      await thread.getByTestId("thread-close").click();
      await poll(
        async () => (await threads(ctx)).find((item) => item.messages[0].body === state.first),
        (item) => item?.status === "open",
        "The thread was not reopened",
      );
      await state.vscode.bringToFront();
      await state.vscode.keyboard.press("F1");
      await state.vscode.keyboard.type("Comments: Focus on Comments View");
      await state.vscode.waitForTimeout(600);
      await state.vscode.keyboard.press("Enter");
      await state.vscode
        .locator(".comments-panel")
        .getByText("Which day is the rollout?")
        .waitFor({ timeout: UI_TIMEOUT_MS });
      await shotVsCode(ctx, "vscode-comments-panel");
      return "resolved and reopened";
    },
  },
  {
    id: "paseo-preview",
    label: "Selected text in Paseo's Markdown preview starts a thread on its source lines",
    narrate: "Selecting text in the rendered document offers a thread, on its source line.",
    async run(ctx) {
      const { page } = ctx;
      await page.bringToFront();
      await openInPaseo(ctx, "plan.md");
      await page.getByText("Rollout plan").waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_000);
      await selectText(page, "the rest of the hosts");
      const start = page.getByTestId("file-thread-start");
      await start.waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("paseo-preview-select");
      await start.click();
      state.preview = `When do these ship? ${JUST_ANSWER}`;
      const box = page.getByTestId("file-thread-box");
      await box.getByTestId("thread-input").fill(state.preview);
      await box.getByTestId("thread-send").click();
      const thread = await answered(ctx, state.preview);
      ctx.expect(
        thread.anchor.startLine === 7 && thread.anchor.endLine === 7,
        `Anchored to ${JSON.stringify(thread.anchor)}`,
      );
      await box.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("paseo-preview-answer");
      // Closed, the passage keeps its mark, which opens the thread again.
      await page.getByText("Rollout plan").click();
      await box.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      await page.getByTestId(`file-thread-mark-${thread.id}`).click();
      await box.waitFor({ timeout: UI_TIMEOUT_MS });
      await page.getByText("Rollout plan").click();
      await box.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      // So does a click on the passage, with the cursor in the reply field.
      const passage = await selectText(page, "the rest of the hosts");
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.mouse.click(passage.x, passage.y);
      await box.waitFor({ timeout: 3_000 });
      ctx.expect(
        await box.evaluate((element) => element.contains(document.activeElement)),
        "A click on the lit text puts the cursor into its thread",
      );
      await page.getByTestId("file-mode-source").click();
      const under = await poll(
        () =>
          page.evaluate(
            () => document.querySelector(".cm-paseo-comment")?.previousElementSibling?.textContent,
          ),
        (text) => text === "the rest of the hosts on Thursday.",
        "The Source view does not show the thread under its line",
      );
      return `${thread.messages[1].body} (under "${under}")`;
    },
  },
  {
    id: "vscode-preview",
    label: "Threads are written, answered and closed in VS Code's Markdown preview",
    narrate: "Selecting text offers a thread; the reply field is in the box; nothing reloads.",
    async run(ctx) {
      const { page } = ctx;
      const { vscode } = state;
      await vscode.bringToFront();
      await openInVsCode(path.join(state.root, "plan.md"));
      await vscode.locator('.editor-actions [aria-label^="Open Preview"]').first().click();
      const preview = await vscodePreview();
      await preview
        .locator(".paseo-bubble")
        .filter({ hasText: "When do these ship?" })
        .waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect(
        (await preview.locator(".paseo-commented").first().textContent()).includes("the rest of"),
        "The commented paragraph is marked",
      );
      let loads = 0;
      vscode.on("framenavigated", () => (loads += 1));
      await selectText(preview, "Tell support");
      const start = preview.locator(".paseo-start");
      await start.scrollIntoViewIfNeeded();
      await shotVsCode(ctx, "vscode-preview-select");
      await start.click();
      const body = `Who is told here? ${JUST_ANSWER}`;
      const written = preview.locator('[data-thread="new"]');
      await written.locator("select").selectOption({ label: "To Pricing agent" });
      await written.locator("textarea").fill(body);
      await written.locator("textarea").press("Enter");
      const thread = await answered(ctx, body);
      ctx.expect(
        thread.anchor.startLine === SUPPORT_LINE && thread.anchor.endLine === SUPPORT_LINE,
        `Anchored to ${JSON.stringify(thread.anchor)}`,
      );
      const box = preview.locator(`[data-thread="${thread.id}"]`);
      await box.locator(".paseo-answer").waitFor({ timeout: UI_TIMEOUT_MS });
      const followUp = `Before or after the rollout? ${JUST_ANSWER}`;
      await box.locator("textarea").fill(followUp);
      await box.locator("textarea").press("Enter");
      await answered(ctx, body, 4);
      await poll(
        () => box.locator(".paseo-answer").count(),
        (count) => count === 2,
        "The preview does not show the second answer",
      );
      await shotVsCode(ctx, "vscode-preview-answer");
      await box.locator("textarea").press("Escape");
      const folded = await box.locator(".paseo-folded").innerText();
      ctx.expect(/Who is told here\?[^]*Answered/.test(folded), `Folded: ${folded}`);
      await shotVsCode(ctx, "vscode-preview-folded");
      await preview.getByText("Tell support").click();
      await poll(
        () => box.locator("textarea").evaluate((field) => field === document.activeElement),
        Boolean,
        "A click on the commented text does not open its thread",
        3_000,
      );
      await box.getByRole("button", { name: "Close thread" }).click();
      await box.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      ctx.expect(loads === 0, `The preview loaded ${loads} pages again`);
      await page.bringToFront();
      await page.getByTestId("file-thread-menu").click();
      await page.getByText("Who is told here?").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await page.keyboard.press("Escape");
      return thread.messages[1].body;
    },
  },
  {
    id: "vscode-keys",
    label:
      "In a raw file: Start thread on a selection, Enter sends, Escape closes, a link opens it",
    narrate: "The same words and keys as a thread in the chat.",
    async run(ctx) {
      const { vscode } = state;
      const file = path.join(state.root, "pricing.py");
      await vscode.bringToFront();
      await openInVsCode(file);
      const open = () => vscode.locator(".review-widget:visible");
      const line = vscode.locator(".view-line").filter({ hasText: "subtotal = sum" }).first();
      await line.waitFor({ timeout: UI_TIMEOUT_MS });
      const at = await line.boundingBox();
      await vscode.mouse.move(at.x + 40, at.y + 9);
      await vscode.mouse.down();
      await vscode.mouse.move(at.x + 120, at.y + 9, { steps: 4 });
      await vscode.mouse.up();
      const lens = vscode.locator(".codelens-decoration a").filter({ hasText: "Start thread" });
      await lens.waitFor({ timeout: UI_TIMEOUT_MS });
      await shotVsCode(ctx, "vscode-lens");
      await lens.click();
      await open().locator(".comment-form").waitFor({ timeout: UI_TIMEOUT_MS });
      await vscode.waitForTimeout(500);
      await vscode.keyboard.type("What does this add up?");
      await vscode.keyboard.press("Shift+Enter");
      await vscode.keyboard.type(JUST_ANSWER);
      await shotVsCode(ctx, "vscode-lens-new");
      await vscode.keyboard.press("Enter");
      await vscode
        .locator(".quick-input-list .monaco-list-row")
        .filter({ hasText: "Pricing agent" })
        .click();
      const thread = await answered(ctx, `What does this add up?\n${JUST_ANSWER}`);
      await vscodeThread(thread.messages[1].body.slice(0, 12)).waitFor({ timeout: UI_TIMEOUT_MS });
      await vscode.keyboard.press("Escape");
      await poll(
        () => open().count(),
        (count) => count === 0,
        "Escape did not close the thread",
      );
      await openInVsCode(file, { line: 5, thread: thread.id });
      await vscodeThread("What does this add up?").waitFor({ timeout: UI_TIMEOUT_MS });
      await shotVsCode(ctx, "vscode-link");
      await vscode.keyboard.press("Escape");
      return thread.messages[1].body;
    },
  },
  {
    id: "at-once",
    label: "The shortcuts start a thread the moment text is selected",
    narrate:
      "The user selects a word and presses the key at once, in the previews and in raw files.",
    async run(ctx) {
      const { page } = ctx;
      const { vscode } = state;
      await page.bringToFront();
      await openInPaseo(ctx, "plan.md");
      await page.getByText("Rollout plan").waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_000);
      await page.getByText("Host group 1 follows.").dblclick({ position: { x: 10, y: 8 } });
      await page.keyboard.press("Tab");
      const input = page.getByTestId("file-thread-new").getByTestId("thread-input");
      await input.waitFor({ timeout: 2_000 });
      await page.keyboard.press("Escape");
      await input.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      await page.getByTestId("file-mode-source").click();
      const source = await editorLine(page, "Host group 1 follows.").boundingBox();
      await page.mouse.dblclick(source.x + 15, source.y + source.height / 2);
      await page.keyboard.press("Control+Shift+m");
      // The preview keeps its place behind the source, with the same box.
      const inSource = page
        .getByTestId("file-source-editor")
        .getByTestId("file-thread-new")
        .getByTestId("thread-input");
      await inSource.waitFor({ timeout: 2_000 });
      await poll(
        () => inSource.evaluate((element) => element === document.activeElement),
        Boolean,
        "The cursor is not in the field of the source editor",
        2_000,
      );
      await page.keyboard.press("Escape");
      await vscode.bringToFront();
      await openInVsCode(path.join(state.root, "pricing.py"));
      const line = vscode.locator(".view-line").filter({ hasText: "subtotal = sum" }).first();
      await line.waitFor({ timeout: UI_TIMEOUT_MS });
      const at = await line.boundingBox();
      await vscode.mouse.dblclick(at.x + 60, at.y + 9);
      await vscode.keyboard.press("Control+Shift+m");
      await vscode
        .locator(".review-widget:visible .comment-form")
        .last()
        .waitFor({ timeout: 3_000 });
      await vscode.waitForTimeout(500);
      const problems = vscode.locator(".markers-panel:visible");
      await vscode.keyboard.press("Control+Shift+m");
      await vscode.waitForTimeout(500);
      ctx.expect((await problems.count()) === 0, "In a thread's field the shortcut does nothing");
      await vscode.keyboard.press("Escape");
      await vscode.mouse.click(at.x + 60, at.y + 9);
      await vscode.keyboard.press("Control+Shift+m");
      await problems.first().waitFor({ timeout: 5_000 });
      await vscode.keyboard.press("Control+Shift+m");
      await problems.first().waitFor({ state: "hidden", timeout: 5_000 });
      await openInVsCode(path.join(state.root, "plan.md"));
      const open = vscode.locator('.editor-actions [aria-label^="Open Preview"]').first();
      if (await open.isVisible()) await open.click();
      const preview = await vscodePreview();
      await vscode.waitForTimeout(800);
      const word = await preview.getByText("Host group 1 follows.").boundingBox();
      await vscode.mouse.dblclick(word.x + 10, word.y + 8);
      await vscode.keyboard.press("Tab");
      const field = preview.locator('[data-thread="new"] textarea');
      await field.waitFor({ timeout: 2_000 });
      ctx.expect(
        await field.evaluate((element) => element === document.activeElement),
        "The cursor is in the field of VS Code's preview",
      );
      await vscode.keyboard.press("Escape");
      return "Tab in both previews, Ctrl+Shift+M in both editors";
    },
  },
  {
    id: "chat",
    label: "The agent's chat shows each comment as one row",
    narrate: "The comment is a collapsed row in the chat, not a wall of prompt text.",
    async run(ctx) {
      const { page } = ctx;
      await page.bringToFront();
      await page.goto(
        `${state.workspaceUrl}?open=${encodeURIComponent(`agent:${state.pricingAgent}`)}`,
      );
      // A turn in which the agent also read a file is folded into one line, which opens to the row.
      const row = page.getByText("pricing.py:6").first();
      const folded = page.getByText("answered in thread").first();
      await row.or(folded).first().waitFor({ timeout: UI_TIMEOUT_MS });
      if (!(await row.isVisible())) await folded.click();
      await row.waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect(
        (await page.getByText("reads the answer there, not in this chat").count()) === 0,
        "The prompt's instructions stay out of the chat",
      );
      await ctx.shot("paseo-chat");
      return "pricing.py:6";
    },
  },
  {
    id: "phone",
    label: "A phone-sized window takes a comment with a tap",
    narrate: "Tapping a line offers the button; the thread fits the screen.",
    async run(ctx) {
      const context = await ctx.page
        .context()
        .browser()
        .newContext({
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
          hasTouch: true,
          isMobile: true,
          storageState: await ctx.page.context().storageState(),
        });
      const phone = await context.newPage();
      await phone.goto(
        `${state.workspaceUrl}?open=${encodeURIComponent(`file:${Buffer.from("pricing.py").toString("base64url")}`)}`,
      );
      await phone.getByText("Why 1 + TAX?").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await editorLine(phone, "subtotal = sum").tap();
      await phone.getByTestId("file-thread-add").tap();
      await phone
        .getByTestId("file-thread-new")
        .getByTestId("thread-input")
        .waitFor({ timeout: UI_TIMEOUT_MS });
      const width = await phone.evaluate(() => {
        const box = document
          .querySelector('[data-testid="file-thread-new"]')
          .getBoundingClientRect();
        return { left: box.left, right: box.right };
      });
      ctx.expect(width.left >= 0 && width.right <= 390, `It fits: ${JSON.stringify(width)}`);
      const shots = path.join(ctx.stack.artifactsDir, "shots");
      await phone.screenshot({ path: path.join(shots, "file-threads-phone.png") });
      await context.close();
      state.editor.stop();
      return JSON.stringify(width);
    },
  },
];
