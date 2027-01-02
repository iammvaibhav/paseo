import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

/** A page of 20 MB: `node scripts/verify/run.mjs show-page-large --up --no-itsaplan --no-code-server`. */
export const meta = {
  name: "show-page-large",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "A 20 MB show_page page with its voice inside as a data URL arrives in parts while other requests go on, " +
    "plays, is not fetched again when its row scrolls back in, and says that it is loading on a slow connection.",
};

const UI_TIMEOUT_MS = 60_000;
const TITLE = "Film with a voice";
const PAGE_BYTES = 20 * 1024 * 1024;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const state = { requests: 0 };

/** Noise as PCM: a real sound file that does not compress. */
function wav(bytes) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  return Buffer.concat([header, randomBytes(bytes)]);
}

function buildPage() {
  const voice = wav(Math.floor((PAGE_BYTES * 3) / 4 / 2) * 2 - 1024).toString("base64");
  return `<h2>A film with its voice inside</h2><audio id="voice" controls src="data:audio/wav;base64,${voice}"></audio>
<button id="play">Play</button><p id="end">End of the page</p>
<script>document.getElementById("play").onclick = () => document.getElementById("voice").play();</script>`;
}

const filler = (name) =>
  Array.from({ length: 40 }, (_, index) => [
    { type: "user_message", text: `Prompt ${name} ${index + 1}` },
    {
      type: "assistant_message",
      messageId: `${name}-${index + 1}`,
      text: Array.from({ length: 5 }, (__, line) => `- ${name} ${index + 1}.${line + 1}`).join(
        "\n",
      ),
    },
  ]).flat();

const frame = (page) => page.frameLocator('[data-testid="show-page-frame"]').last();

/** Until the sound's length is known: the whole page is there and its data URL was read. */
async function loaded(page) {
  const started = Date.now();
  await frame(page).locator("#voice").waitFor({ timeout: UI_TIMEOUT_MS });
  await frame(page)
    .locator("#voice")
    .evaluate(
      (voice) =>
        voice.readyState > 0 ||
        new Promise((resolve) => voice.addEventListener("loadedmetadata", () => resolve(true))),
    );
  return Date.now() - started;
}

async function scrollChat(page, delta, done) {
  await page.getByTestId("agent-chat-scroll").first().waitFor({ timeout: UI_TIMEOUT_MS });
  await page.waitForTimeout(1_000);
  const chat = await page.getByTestId("agent-chat-scroll").first().boundingBox();
  await page.mouse.move(chat.x + chat.width - 24, chat.y + chat.height / 2);
  for (let turn = 0; turn < 120 && !(await done()); turn += 1) {
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(80);
  }
}

export const steps = [
  {
    id: "publish",
    label: "show_page takes a 20 MB file",
    narrate: "A page of twenty megabytes is published.",
    async run(ctx) {
      const dir = path.join(ctx.artifactsDir, "show-page-large");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "film.html"), buildPage());
      const dist = path.join(repoRoot, "packages/server/dist/server/server/page-tools");
      const { registerPageTools } = await import(path.join(dist, "tools.js"));
      const { PageStore } = await import(path.join(dist, "page-store.js"));
      const { PagePreviewBrowser } = await import(path.join(dist, "preview-browser.js"));
      const previewBrowser = new PagePreviewBrowser({ info() {}, warn() {} });
      const handlers = new Map();
      registerPageTools({
        registerTool: (name, _config, handler) => handlers.set(name, handler),
        previewBrowser,
        pageStore: new PageStore(ctx.host().home),
        resolveCallerCwd: () => dir,
      });
      const input = { title: TITLE, path: "film.html" };
      const shown = await handlers.get("show_page")(input);
      ctx.expect(!shown.isError, `show_page: ${JSON.stringify(shown.content)}`);
      const started = Date.now();
      const preview = await handlers.get("preview_page")({ path: "film.html" });
      const previewMs = Date.now() - started;
      await previewBrowser.close();
      ctx.expect(
        !preview.isError,
        `preview_page: ${JSON.stringify(preview.content).slice(0, 300)}`,
      );
      const { client } = ctx.host();
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: "Large page",
      });
      const agent = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId: workspace.id,
        title: "Film maker",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "Make a film",
        featureValues: {
          mockTimelineTurns: [
            [
              ...filler("before"),
              {
                type: "tool_call",
                callId: "large-page",
                name: "show_page",
                status: "completed",
                error: null,
                detail: { type: "unknown", input, output: { content: shown.content } },
              },
              ...filler("after"),
            ],
          ],
        },
      });
      await client.waitForAgentUpsert(agent.id, (s) => s.status === "idle", 20_000);
      const host = ctx.host();
      state.url = `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${workspace.id}?open=${encodeURIComponent(`agent:${agent.id}`)}`;
      return `preview_page took ${previewMs} ms`;
    },
  },
  {
    id: "desktop",
    label: "The page arrives, plays, and is fetched once",
    narrate:
      "The page arrives and its voice plays. Scrolled away and back, it is not fetched again.",
    async run(ctx) {
      const { page } = ctx;
      page.on("websocket", (socket) =>
        socket.on("framesent", ({ payload }) => {
          if (String(payload).includes("page.content.get.request")) state.requests += 1;
        }),
      );
      await page.addInitScript(() => {
        globalThis.__PASEO_E2E_WEB_PARTIAL_VIRTUALIZATION_THRESHOLD = 20;
        globalThis.__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS = 1;
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(state.url);
      const card = page.getByTestId("show-page-card");
      await scrollChat(page, -900, async () => (await card.count()) > 0);
      const first = await loaded(page);
      const requests = state.requests;
      ctx.expect(requests >= 40, `20 MB came in parts: ${requests} requests`);
      await frame(page).locator("#play").click();
      await page.waitForTimeout(600);
      const at = await frame(page)
        .locator("#voice")
        .evaluate((voice) => voice.currentTime);
      ctx.expect(at > 0, `The voice plays: ${at} s`);
      await ctx.shot("desktop");
      await scrollChat(page, 900, async () => (await card.count()) === 0);
      ctx.expect((await card.count()) === 0, "The row of the page is gone while it is far away");
      const back = Date.now();
      await scrollChat(page, -900, async () => (await card.count()) > 0);
      await loaded(page);
      const again = Date.now() - back;
      ctx.expect(state.requests === requests, `Not fetched again: ${state.requests} requests`);
      return `first ${first} ms, back after scrolling ${again} ms, ${requests} parts`;
    },
  },
  {
    id: "phone",
    label: "On a phone's connection the card says that the page is loading",
    narrate: "On a slow connection the card says that the page is loading, and then shows it.",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => {
        // Playwright cannot slow a WebSocket down, so each part waits here as on a phone's link.
        const { send } = WebSocket.prototype;
        WebSocket.prototype.send = function (data) {
          const isPart = typeof data === "string" && data.includes("page.content.get.request");
          if (isPart) setTimeout(() => send.call(this, data), 150);
          else send.call(this, data);
        };
      });
      await page.reload();
      const card = page.getByTestId("show-page-card");
      await scrollChat(page, -900, async () => (await card.count()) > 0);
      await page.getByText("Loading page…").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("phone-loading");
      const ms = await loaded(page);
      ctx.expect((await page.getByText("Loading page…").count()) === 0, "The line goes away");
      await ctx.shot("phone");
      return `${ms} ms`;
    },
  },
];
