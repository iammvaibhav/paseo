import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const meta = {
  name: "ui-glass-floating-surfaces",
  tier: "ui",
  hosts: 1,
  description:
    "The chat outline list and other floating surfaces are frosted like menus in the macOS glass theme and solid in opaque themes, and the outline list still scrubs, scrolls and jumps.",
};

const TIMEOUT_MS = 30_000;
const VIEWPORT = { width: 1440, height: 900 };
const PROMPT_COUNT = 40;
const PAGE_TURN = 20;
const DIAGRAM_TURN = 35;
const PAGE_TITLE = "Outline backdrop page";
const FROST_FILTER_ID = "paseo-glass-frost";
// Edge contrast behind the list relative to the same area uncovered. The frost leaves about a
// tenth; a clear surface leaves most of it.
const MAX_BACKDROP_SHARPNESS = 0.3;
// Dense text scores about 5 here and a line gap about 0.
const MIN_TEXT_SHARPNESS = 2;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// "mono" with the macOS desktop bridge is the glass theme over a translucent window; the rest are
// opaque themes in a plain browser.
const SCENARIOS = [
  { name: "mac-glass", theme: "mono", mac: true },
  { name: "browser-mono", theme: "mono", mac: false },
  { name: "browser-dark", theme: "dark", mac: false },
  { name: "browser-light", theme: "light", mac: false },
];

const state = {
  workspaceId: null,
  submoduleWorkspaceId: null,
  agentId: null,
  archivedAgentIds: [],
  failures: [],
};

function observe(ctx, condition, message) {
  if (condition) return;
  state.failures.push(message);
  ctx.log(`✗ ${message}`);
}

function assertObserved(ctx) {
  const failures = state.failures.splice(0);
  ctx.expect(failures.length === 0, `failures:\n  - ${failures.join("\n  - ")}`);
}

function git(cwd, args) {
  execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, stdio: "ignore" });
}

function initRepo(dir) {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "verify@paseo.dev"]);
  git(dir, ["config", "user.name", "Paseo Verify"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
}

async function createSubmoduleRepo(root) {
  const library = path.join(root, "library");
  const app = path.join(root, "app");
  for (const dir of [library, app]) {
    await fsp.mkdir(dir, { recursive: true });
    initRepo(dir);
    await fsp.writeFile(path.join(dir, "index.ts"), "export const value = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "initial"]);
  }
  git(app, ["submodule", "add", library, "vendor/library"]);
  git(app, ["commit", "-m", "add submodule"]);
  await fsp.writeFile(
    path.join(app, "index.ts"),
    Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i};`).join("\n"),
  );
  return app;
}

async function publishPage(ctx) {
  const dir = path.join(ctx.artifactsDir, "glass-floating-surfaces");
  await fsp.mkdir(dir, { recursive: true });
  const rows = Array.from(
    { length: 24 },
    (_, i) => `<tr><td>service-${i}</td><td>${i * 37} ms</td><td>checked against staging</td></tr>`,
  ).join("");
  await fsp.writeFile(
    path.join(dir, "page.html"),
    `<table><thead><tr><th>Service</th><th>Latency</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table>`,
  );
  const serverDist = path.join(repoRoot, "packages/server/dist/server/server/page-tools");
  const { registerPageTools } = await import(path.join(serverDist, "tools.js"));
  const { PageStore } = await import(path.join(serverDist, "page-store.js"));
  const handlers = new Map();
  registerPageTools({
    registerTool: (name, _config, handler) => handlers.set(name, handler),
    previewBrowser: { capture: async () => ({ kind: "failed", message: "unused" }) },
    pageStore: new PageStore(ctx.host().home),
    resolveCallerCwd: () => dir,
  });
  const input = { title: PAGE_TITLE, path: "page.html" };
  const result = await handlers.get("show_page")(input);
  ctx.expect(!result.isError, `show_page failed: ${JSON.stringify(result.content)}`);
  return { input, output: { content: result.content } };
}

function buildTimeline(pageCall) {
  const sentence =
    "Real Django, signed tokens and databases; recorded responses matched the existing cleanup PR.";
  return Array.from({ length: PROMPT_COUNT }, (_prompt, i) => {
    const n = i + 1;
    const items = [
      { type: "user_message", text: `Outline prompt ${n}: compare the callers and list every gap` },
    ];
    if (n === PAGE_TURN) {
      items.push({
        type: "tool_call",
        callId: "glass-floating-page",
        name: "show_page",
        status: "completed",
        error: null,
        detail: { type: "unknown", ...pageCall },
      });
    }
    const code = Array.from(
      { length: 8 },
      (_, line) => `  const caller${line} = await resolveScope(request, "scope:${n}.${line}");`,
    ).join("\n");
    if (n === DIAGRAM_TURN) {
      items.push({
        type: "assistant_message",
        messageId: "glass-floating-diagram",
        text: "```mermaid\nflowchart LR\n  portal --> harness --> staging\n```",
      });
    }
    items.push({
      type: "assistant_message",
      messageId: `glass-floating-${n}`,
      text: `${sentence} ${sentence} ${sentence}\n\n\`\`\`ts\nasync function check${n}() {\n${code}\n}\n\`\`\`\n\n${sentence} ${sentence}`,
    });
    return items;
  }).flat();
}

/** Runs on every load; the scenario's flags are in localStorage, which survives the reload. */
function installScenario() {
  if (localStorage.getItem("verify:mac") !== "1") return;
  const noop = async () => {};
  window.paseoDesktop = {
    platform: "darwin",
    windowChromeMode: "native-mac",
    invoke: async (command) =>
      command === "get_desktop_settings"
        ? { releaseChannel: "stable", daemon: { manageBuiltInDaemon: false } }
        : {},
    getPendingOpenProject: async () => null,
    browser: {
      profilePartition: "persist:paseo-verify",
      registerAttachedBrowser: noop,
      unregisterWorkspaceBrowser: noop,
      setWorkspaceActiveBrowser: noop,
      focus: async () => true,
      executeAutomationCommand: async () => ({}),
      setShortcutPolicy: noop,
      clearProfile: noop,
      captureElement: async () => null,
      copyElement: async () => false,
      openDevTools: noop,
    },
    browserEditor: {
      setInsecureOrigins: async () => ({ restartRequired: false }),
      getInsecureOrigins: async () => [],
    },
    events: { on: () => () => {} },
    window: {},
    dialog: {},
    notification: {},
    opener: { openUrl: noop },
    editor: {},
    webUtils: { getPathForFile: () => "" },
    menu: {},
    agentNavigation: { ready: async () => null },
  };
  // Stands in for the wallpaper behind a translucent window.
  document.addEventListener("DOMContentLoaded", () => {
    const wallpaper = document.createElement("style");
    wallpaper.textContent =
      "html{background-image:linear-gradient(120deg,#1d3f5e,#4a5d52 45%,#a0623d)!important;background-attachment:fixed}";
    document.head.appendChild(wallpaper);
  });
}

async function openRoute(ctx, scenario, route) {
  const { page } = ctx;
  if (page.url() === "about:blank") {
    await page.addInitScript(installScenario);
    await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: TIMEOUT_MS });
  }
  await page.evaluate(
    ({ theme, mac }) => {
      const key = "@paseo:app-settings";
      const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(key, JSON.stringify({ ...settings, theme }));
      localStorage.setItem("verify:mac", mac ? "1" : "0");
    },
    { theme: scenario.theme, mac: scenario.mac },
  );
  await page.goto(`${ctx.host().httpUrl}${route}`, {
    waitUntil: "domcontentloaded",
    timeout: TIMEOUT_MS,
  });
}

function workspaceRoute(ctx, workspaceId, suffix = "") {
  return `/h/${encodeURIComponent(ctx.host().serverId)}/workspace/${encodeURIComponent(workspaceId)}${suffix}`;
}

async function openChat(ctx, scenario) {
  const { page } = ctx;
  await openRoute(
    ctx,
    scenario,
    workspaceRoute(ctx, state.workspaceId, `?open=agent:${encodeURIComponent(state.agentId)}`),
  );
  const rail = page.getByTestId("chat-outline-rail");
  await rail.waitFor({ state: "visible", timeout: TIMEOUT_MS });
  await rail.getByRole("tab").nth(23).waitFor({ state: "visible", timeout: TIMEOUT_MS });
}

function outlineList(page) {
  return page.getByTestId("chat-outline-list");
}

async function openOutlineAt(page, position) {
  // The agent's launch prompt is the first entry of the outline, ahead of the seeded ones.
  const tick = Math.min(23, Math.floor(((position + 1) * 24 - 1) / (PROMPT_COUNT + 1)));
  await page.getByTestId("chat-outline-rail").getByRole("tab").nth(tick).hover();
  await outlineList(page).waitFor({ state: "visible", timeout: TIMEOUT_MS });
}

async function closeOutline(page) {
  await page.mouse.move(1100, 450);
  await outlineList(page).waitFor({ state: "hidden", timeout: TIMEOUT_MS });
}

async function jumpToPrompt(page, position) {
  await openOutlineAt(page, position);
  await outlineList(page).hover();
  await outlineList(page)
    .getByRole("option", { name: `Outline prompt ${position}:` })
    .click();
  await outlineList(page).waitFor({ state: "hidden", timeout: TIMEOUT_MS });
  await page
    .getByTestId("user-message")
    .filter({ hasText: `Outline prompt ${position}:` })
    .first()
    .waitFor({ state: "visible", timeout: TIMEOUT_MS });
  await page.mouse.move(1100, 450);
  await page.waitForTimeout(600);
}

/** The fill, border and filter an element paints, plus any ancestor that would cancel a filter. */
function readSurface(locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const cancelledBy = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      const parent = getComputedStyle(node);
      if (
        Number(parent.opacity) < 1 ||
        parent.filter !== "none" ||
        parent.backdropFilter !== "none" ||
        parent.maskImage !== "none" ||
        parent.clipPath !== "none" ||
        parent.mixBlendMode !== "normal"
      ) {
        cancelledBy.push(node.dataset.testid ?? node.tagName);
      }
    }
    return {
      fill: style.backgroundColor,
      border: style.borderTopColor,
      filter: style.backdropFilter,
      cancelledBy,
    };
  });
}

function fillAlpha(fill) {
  if (fill === "transparent") return 0;
  const channels = fill.match(/[\d.]+/g) ?? [];
  return channels.length === 4 ? Number(channels[3]) : 1;
}

/** Mean brightness step between neighbouring pixels: high over sharp text, low over a blur. */
async function readSharpness(page, clip) {
  return measurePng(page, (await page.screenshot({ clip })).toString("base64"));
}

function measurePng(page, png, region = null) {
  return page.evaluate(
    async ({ base64, region: crop }) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      const {
        x: left,
        y: top,
        width,
        height,
      } = crop ?? {
        x: 0,
        y: 0,
        width: bitmap.width,
        height: bitmap.height,
      };
      const { data } = context.getImageData(left, top, width, height);
      const luma = (at) => 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
      let total = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 1; x < width; x += 1) {
          const at = (y * width + x) * 4;
          total += Math.abs(luma(at) - luma(at - 4));
        }
      }
      return total / (height * (width - 1));
    },
    { base64: png, region },
  );
}

/**
 * The last frame the page put on screen. A screenshot forces a full redraw, which hides a surface
 * whose frost Chromium dropped and never restored; the screencast only copies what was drawn.
 */
async function recordFrames(page, run) {
  const session = await page.context().newCDPSession(page);
  let frame = null;
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    frame = data;
    session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await session.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
  await run();
  await session.send("Page.stopScreencast");
  await session.detach();
  return frame;
}

/** How much of the chat's edge contrast is left behind the open list, its own rows hidden. */
async function measureBackdrop(page, position) {
  await openOutlineAt(page, position);
  await page.waitForTimeout(300);
  const box = await outlineList(page).boundingBox();
  const clip = { x: box.x + 8, y: box.y + 8, width: box.width - 16, height: box.height - 16 };
  const setRows = (visibility) =>
    page.getByTestId("chat-outline-list-scroll").evaluate((element, value) => {
      element.style.visibility = value;
    }, visibility);
  await setRows("hidden");
  const covered = await readSharpness(page, clip);
  await setRows("");
  await closeOutline(page);
  const uncovered = await readSharpness(page, clip);
  return { ratio: covered / uncovered, uncovered };
}

/** Scrolls until chat text sits where toasts appear, at the top centre of the chat. */
async function putTextUnderToast(page) {
  const chat = await page
    .locator('[data-testid="agent-chat-scroll"]:visible')
    .first()
    .boundingBox();
  const clip = { x: chat.x + chat.width / 2 - 100, y: chat.y + 14, width: 200, height: 36 };
  await page.mouse.move(chat.x + chat.width / 2, chat.y + chat.height / 2);
  for (let step = 0; step < 20; step += 1) {
    if ((await readSharpness(page, clip)) > MIN_TEXT_SHARPNESS) return;
    await page.mouse.wheel(0, 25);
    await page.waitForTimeout(200);
  }
  throw new Error("no chat text scrolled under the toast position");
}

async function shootOutline(ctx, scenario, position, label) {
  await openOutlineAt(ctx.page, position);
  await ctx.page.waitForTimeout(300);
  await ctx.shot(`${scenario.name}-${label}`);
}

async function checkOutline(ctx, scenario) {
  const { page } = ctx;
  await openChat(ctx, scenario);

  await jumpToPrompt(page, 30);
  await shootOutline(ctx, scenario, 28, "text-and-code");
  const surface = await readSurface(outlineList(page));
  ctx.log(`${scenario.name} list: ${JSON.stringify(surface)}`);
  const text = await measureBackdrop(page, 28);

  await jumpToPrompt(page, PAGE_TURN);
  const frame = page.locator(`iframe[data-testid="show-page-frame"][title="${PAGE_TITLE}"]`);
  await frame.first().waitFor({ state: "visible", timeout: TIMEOUT_MS });
  await page.waitForTimeout(800);
  await shootOutline(ctx, scenario, 18, "show-page");
  const embedded = await measureBackdrop(page, 18);
  ctx.log(
    `${scenario.name} sharpness behind list: text ${text.ratio.toFixed(3)}, show_page ${embedded.ratio.toFixed(3)}`,
  );

  for (const [label, sample] of [
    ["text and code", text],
    ["show_page", embedded],
  ]) {
    observe(ctx, sample.uncovered > 1, `${scenario.name}: ${label} is under the list`);
    observe(
      ctx,
      sample.ratio < MAX_BACKDROP_SHARPNESS,
      `${scenario.name}: ${label} stays ${(sample.ratio * 100).toFixed(0)}% as sharp behind the list`,
    );
  }
  if (scenario.mac) {
    observe(ctx, surface.filter.includes(FROST_FILTER_ID), `list has no frost: ${surface.filter}`);
    observe(
      ctx,
      surface.cancelledBy.length === 0,
      `frost cancelled by ancestors: ${surface.cancelledBy.join(", ")}`,
    );
  } else {
    observe(ctx, fillAlpha(surface.fill) === 1, `${scenario.name}: list fill is ${surface.fill}`);
  }
  return surface;
}

function observeGlass(ctx, label, surface, menu) {
  ctx.log(`${label}: ${JSON.stringify(surface)}`);
  observe(
    ctx,
    surface.fill === menu.fill && surface.filter === menu.filter,
    `${label} paints ${surface.fill} / ${surface.filter}, menus paint ${menu.fill} / ${menu.filter}`,
  );
}

export const steps = [
  {
    id: "seed",
    label: "Seed a 40-prompt chat with dense text, code blocks and an inline show_page",
    narrate: "A long chat with text, code blocks and an inline page.",
    async run(ctx) {
      const { client } = ctx.host();
      const pageCall = await publishPage(ctx);
      const submoduleRepo = await createSubmoduleRepo(
        path.join(ctx.host().home, `glass-submodules-${Date.now()}`),
      );
      const submodules = await client.createWorkspace({
        source: { kind: "directory", path: submoduleRepo },
        title: "Glass submodules",
      });
      state.submoduleWorkspaceId = submodules.workspace?.id;
      const workspace = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: "Glass floating surfaces",
      });
      state.workspaceId = workspace.workspace?.id;
      ctx.expect(state.workspaceId && state.submoduleWorkspaceId, "both workspaces were created");
      const agent = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId: state.workspaceId,
        title: "Outline chat",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "Seed the outline",
        featureValues: { mockTimelineTurns: [buildTimeline(pageCall)] },
      });
      await client.waitForAgentUpsert(agent.id, (s) => s.status === "idle", 20_000);
      state.agentId = agent.id;
      for (let index = 0; index < 2; index += 1) {
        const sibling = await client.createAgent({
          provider: "mock",
          cwd: ctx.fixtureRepo,
          workspaceId: state.workspaceId,
          title: `Agent to archive ${index + 1}`,
          modeId: "load-test",
          model: "e2e-fast-stream",
          initialPrompt: "Wait to be archived",
          featureValues: {
            mockTimelineTurns: [
              [{ type: "assistant_message", messageId: `archive-${index}`, text: "Ready." }],
            ],
          },
        });
        await client.waitForAgentUpsert(sibling.id, (s) => s.status === "idle", 20_000);
        state.archivedAgentIds.push(sibling.id);
      }
      await ctx.page.setViewportSize(VIEWPORT);
      return `workspace ${state.workspaceId}, agent ${agent.id}`;
    },
  },
  ...SCENARIOS.map((scenario) => ({
    id: `outline-${scenario.name}`,
    label: `Outline list hides the chat behind it (${scenario.name})`,
    narrate: `Outline list over text, code and a page, ${scenario.name}.`,
    async run(ctx) {
      await checkOutline(ctx, scenario);
      assertObserved(ctx);
      return `${scenario.name} readable over text, code and show_page`;
    },
  })),
  {
    id: "outline-interaction",
    label: "Hover, wheel scroll and row click still work in the glass list",
    narrate: "Hovering, scrolling and clicking a row still work.",
    async run(ctx) {
      const { page } = ctx;
      await openChat(ctx, SCENARIOS[0]);
      await openOutlineAt(page, 12);
      const list = outlineList(page);
      const colorOf = (position) =>
        list
          .getByRole("option", { name: `Outline prompt ${position}:` })
          .getByText(`Outline prompt ${position}:`)
          .evaluate((element) => getComputedStyle(element).color);
      const inRange = await colorOf(12);
      const edge = await colorOf(16);
      observe(ctx, inRange !== edge, `rows outside the hovered dash are dimmed (${edge})`);

      await list.hover();
      const scroller = page.getByTestId("chat-outline-list-scroll");
      const before = await scroller.evaluate((element) => element.scrollTop);
      await page.mouse.wheel(0, 140);
      await page.waitForTimeout(400);
      const after = await scroller.evaluate((element) => element.scrollTop);
      observe(ctx, after > before, `wheel moved the list from ${before} to ${after}`);

      const row = list.getByRole("option", { name: "Outline prompt 17:" });
      await row.hover();
      await page.waitForTimeout(200);
      const rowFill = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
      observe(ctx, fillAlpha(rowFill) > 0, `hovered row is highlighted (${rowFill})`);
      await ctx.shot("mac-glass-row-hover");
      await row.click();
      await list.waitFor({ state: "hidden", timeout: TIMEOUT_MS });
      await page
        .getByTestId("user-message")
        .filter({ hasText: "Outline prompt 17:" })
        .first()
        .waitFor({ state: "visible", timeout: TIMEOUT_MS });
      assertObserved(ctx);
      return "range dimming, wheel scroll, row hover and jump to prompt 17";
    },
  },
  {
    id: "archive-toast",
    label: "The Agent archived toast stays frosted after it fades in, and Undo works",
    narrate: "The archive toast is frosted over the chat, and Undo restores the agent.",
    async run(ctx) {
      const { page } = ctx;
      const [glass] = SCENARIOS;
      const [undoneId, measuredId] = state.archivedAgentIds;
      await openChat(ctx, glass);
      const toast = page.getByTestId("agent-archived-toast");
      const tabOf = (agentId) =>
        page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true }).first();
      let box = null;
      const archive = (agentId) =>
        recordFrames(page, async () => {
          await tabOf(agentId).hover();
          await page
            .getByTestId(`workspace-agent-close-${agentId}`)
            .filter({ visible: true })
            .first()
            .click();
          await toast.waitFor({ state: "visible", timeout: TIMEOUT_MS });
          await page.waitForTimeout(1200);
          box = await toast.boundingBox();
        });

      await jumpToPrompt(page, 30);
      await putTextUnderToast(page);
      // Chromium can leave the frost off for good once a script fades an ancestor, and whether it
      // recovers depends on what repaints later, so check for the cause on every frame.
      await page.evaluate(() => {
        window.lowestToastAncestorOpacity = 1;
        const sample = () => {
          let node = document.querySelector('[data-testid="agent-archived-toast"]');
          for (; node; node = node.parentElement) {
            window.lowestToastAncestorOpacity = Math.min(
              window.lowestToastAncestorOpacity,
              Number(getComputedStyle(node).opacity),
            );
          }
          requestAnimationFrame(sample);
        };
        sample();
      });
      const shown = await archive(undoneId);
      const shotDir = path.join(ctx.stack.proofDir, "shots");
      await fsp.mkdir(shotDir, { recursive: true });
      await fsp.writeFile(
        path.join(shotDir, "mac-glass-archive-toast.png"),
        Buffer.from(shown, "base64"),
      );
      await page.getByTestId("agent-archived-toast-undo").click();
      await toast.waitFor({ state: "hidden", timeout: TIMEOUT_MS });
      await tabOf(undoneId).waitFor({ state: "visible", timeout: TIMEOUT_MS });

      const ancestorOpacity = await page.evaluate(() => window.lowestToastAncestorOpacity);
      observe(
        ctx,
        ancestorOpacity === 1,
        `an ancestor of the toast card fades (opacity ${ancestorOpacity}), which cancels its frost`,
      );

      // Undo opens the restored agent; go back to the long chat.
      await tabOf(state.agentId).click();
      await jumpToPrompt(page, 30);
      await putTextUnderToast(page);

      // Hidden before the toast mounts, so nothing about the settled toast changes.
      await page.addStyleTag({
        content: '[data-testid="agent-archived-toast"] > * > * { visibility: hidden !important }',
      });
      const coveredFrame = await archive(measuredId);
      const inset = 8;
      const region = {
        x: Math.round(box.x + inset * 2),
        y: Math.round(box.y + inset),
        width: Math.round(box.width - inset * 4),
        height: Math.round(box.height - inset * 2),
      };
      await page.mouse.move(1100, 500);
      await toast.waitFor({ state: "hidden", timeout: TIMEOUT_MS });
      await page.waitForTimeout(300);
      const { data } = await page
        .context()
        .newCDPSession(page)
        .then((session) => session.send("Page.captureScreenshot", { format: "png" }));
      const covered = await measurePng(page, coveredFrame, region);
      const uncovered = await measurePng(page, data, region);
      const ratio = covered / uncovered;
      ctx.log(`toast sharpness ${covered.toFixed(2)} of ${uncovered.toFixed(2)}`);
      observe(ctx, uncovered > 1, `chat text is under the toast (${uncovered.toFixed(2)})`);
      observe(
        ctx,
        ratio < MAX_BACKDROP_SHARPNESS,
        `the chat stays ${(ratio * 100).toFixed(0)}% as sharp behind the settled toast`,
      );
      assertObserved(ctx);
      return `chat ${(ratio * 100).toFixed(0)}% as sharp behind the toast, Undo restored the agent`;
    },
  },
  {
    id: "matches-menus",
    label: "Outline list and other popups paint the same glass as menus",
    narrate: "Every popup uses the same glass as the menus.",
    async run(ctx) {
      const { page } = ctx;
      const [glass] = SCENARIOS;
      await openChat(ctx, glass);
      await openOutlineAt(page, 12);
      const list = await readSurface(outlineList(page));
      await closeOutline(page);

      await page
        .getByTestId(`workspace-tab-agent_${state.agentId}`)
        .first()
        .click({ button: "right" });
      const menuItem = page.locator('[data-menu-item="true"]').first();
      await menuItem.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      const menu = await menuItem.evaluate((element) => {
        for (let node = element; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.backdropFilter !== "none") {
            return { fill: style.backgroundColor, filter: style.backdropFilter };
          }
        }
        return null;
      });
      ctx.expect(menu !== null, "menus are frosted in the glass theme");
      await page.keyboard.press("Escape");
      observeGlass(ctx, "outline list", list, menu);

      const frosted = () =>
        page.evaluate(() => {
          const surface = [...document.querySelectorAll("#overlay-root *")].find(
            (element) => getComputedStyle(element).backdropFilter !== "none",
          );
          if (!surface) return { fill: "missing", filter: "missing" };
          const style = getComputedStyle(surface);
          return { fill: style.backgroundColor, filter: style.backdropFilter };
        });
      await page.getByTestId("workspace-explorer-toggle").first().hover();
      await page.getByRole("tooltip").first().waitFor({ state: "attached", timeout: TIMEOUT_MS });
      await page.waitForTimeout(300);
      observeGlass(ctx, "tooltip", await frosted(), menu);
      await page.mouse.move(900, 450);
      await page.waitForTimeout(400);

      // The jump-to-latest button stays mounted over the chat, so it is dense instead of frosted.
      await jumpToPrompt(page, 10);
      const jump = page.getByTestId("scroll-to-bottom-button");
      await jump.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      const jumpFill = (await readSurface(jump)).fill;
      observe(ctx, fillAlpha(jumpFill) >= 0.9, `jump-to-latest fill is ${jumpFill}`);

      // So do the diagram's zoom buttons.
      await jumpToPrompt(page, DIAGRAM_TURN);
      const toolbar = page.getByTestId("zoomable-viewport-toolbar").first();
      await toolbar.waitFor({ state: "attached", timeout: TIMEOUT_MS });
      await toolbar.locator("..").hover();
      await page.waitForTimeout(300);
      await ctx.shot("mac-glass-diagram-toolbar");
      const zoomFill = (await readSurface(toolbar.getByRole("button").first())).fill;
      observe(ctx, fillAlpha(zoomFill) >= 0.9, `diagram toolbar fill is ${zoomFill}`);

      await openRoute(ctx, glass, workspaceRoute(ctx, state.submoduleWorkspaceId));
      const explorerToggle = page.getByTestId("workspace-explorer-toggle").first();
      await explorerToggle.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      if ((await explorerToggle.getAttribute("aria-expanded")) !== "true") {
        await explorerToggle.click();
      }
      await page.getByTestId("workspace-tab-changes_tree").first().click();
      const changes = page.getByTestId("changes-tree-panel").first();
      await changes.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      await changes.getByText("root", { exact: true }).click();
      const submoduleRow = page.getByText("library", { exact: true }).last();
      await submoduleRow.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      await page.waitForTimeout(400);
      await ctx.shot("mac-glass-submodule-picker");
      const picker = await submoduleRow.evaluate((element) => {
        for (let node = element; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.position === "absolute" && style.boxShadow !== "none") {
            return { fill: style.backgroundColor, filter: style.backdropFilter };
          }
        }
        return { fill: "missing", filter: "missing" };
      });
      observeGlass(ctx, "submodule picker", picker, menu);
      await page.keyboard.press("Escape");

      await page
        .locator(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${state.workspaceId}"]`)
        .first()
        .hover({ position: { x: 60, y: 10 } });
      const hoverCard = page.getByTestId("workspace-hover-card").first();
      await hoverCard.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      await page.waitForTimeout(300);
      const cardSurface = await hoverCard.evaluate((element) => {
        const style = getComputedStyle(element);
        return { fill: style.backgroundColor, filter: style.backdropFilter };
      });
      await ctx.shot("mac-glass-hover-card");
      observeGlass(ctx, "workspace hover card", cardSurface, menu);

      const target = page
        .locator(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${state.workspaceId}"]`)
        .first();
      await target.click();
      await page
        .getByTestId("chat-outline-rail")
        .waitFor({ state: "visible", timeout: TIMEOUT_MS });
      // The desktop app ships the switcher without keys; the command center opens it.
      await page.keyboard.press("Meta+k");
      const commandCenter = page.getByTestId("command-center-panel");
      await commandCenter.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      await page.waitForTimeout(400);
      await ctx.shot("mac-glass-command-center");
      observeGlass(ctx, "command center", await readSurface(commandCenter), menu);
      await page.keyboard.type("Switch recent workspace");
      await page.getByText("Switch recent workspace", { exact: true }).first().click();
      const switcher = page.getByTestId("workspace-switcher-hud");
      await switcher.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      await page.waitForTimeout(400);
      await ctx.shot("mac-glass-workspace-switcher");
      observeGlass(ctx, "workspace switcher", await readSurface(switcher), menu);
      await page.keyboard.press("Escape");

      await openRoute(
        ctx,
        glass,
        `/settings/hosts/${encodeURIComponent(ctx.host().serverId)}/agent-profiles`,
      );
      await page.getByTestId("agent-profiles-add-button").click();
      const drawer = page.getByTestId("agent-profile-drawer");
      await drawer.waitFor({ state: "visible", timeout: TIMEOUT_MS });
      await page.waitForTimeout(400);
      await ctx.shot("mac-glass-agent-profile-drawer");
      observeGlass(ctx, "agent profile drawer", await readSurface(drawer), menu);

      assertObserved(ctx);
      return `all paint ${menu.fill} with the frost filter`;
    },
  },
];
