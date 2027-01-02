import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { declineArtifactsPlugin } from "../lib/artifacts-plugin.mjs";

/**
 * No model is needed: `node scripts/verify/run.mjs page-thread-place --up --no-itsaplan
 * --no-code-server --no-commander`. ELECTRON_CDP runs it in Electron's Chromium, as the desktop app
 * has it (see scripts/verify/electron-cdp-launch.cjs).
 */
export const meta = {
  name: "page-thread-place",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "A thread on a long page with parts that open and close stands beside its text at once, and " +
    "stays there while the chat scrolls, when it is sent, when the page gets longer or shorter, " +
    "with several threads, after a reload, in a narrow window and at phone width.",
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UI_TIMEOUT_MS = 20_000;
const FRAME = 'iframe[data-testid="show-page-frame"]';
/** The box's first line may be a little above or below the text's. */
const BESIDE = 20;
const state = {};

const part = (number) =>
  `<details id="part-${number}"${number % 2 ? " open" : ""}><summary>Part ${number}</summary>` +
  `<p>Sentence ${number} is about the lamp in room ${number}.</p>` +
  `<div style="height:420px;border:1px solid">Drawing ${number}</div></details>`;
const PAGE =
  "<h1>Rooms</h1>" +
  Array.from({ length: 24 }, (_, index) => part(index + 1)).join("") +
  '<button id="fold">Fold</button><section id="folded"><p>The attic holds two trunks.</p></section>' +
  "<script>document.getElementById('fold').onclick=()=>{const s=document.getElementById('folded');" +
  "s.hidden=!s.hidden}</script>";

const sentence = (number) => `Sentence ${number} is about the lamp in room ${number}.`;
const inPage = (page) => page.frameLocator(FRAME);
const activeBox = (page) => page.locator('[data-thread-frame="active"]');

/** Tops in the window: the text, and the box with this quote. Null while it does not show. */
async function look(page, text) {
  const line = await inPage(page).getByText(text).boundingBox();
  const scroller = await page.getByTestId("agent-chat-scroll").boundingBox();
  const box = await page.evaluate(
    (quote) => {
      const frames = [
        ...document.querySelectorAll("[data-thread-frame], [data-testid=thread-popover]"),
      ];
      const frame = frames.find((each) => each.innerText.includes(quote));
      if (!frame || frame.style.opacity === "0") return null;
      const { bottom, height, top } = frame.getBoundingClientRect();
      return { top, bottom, height };
    },
    text.slice(0, 20),
  );
  return {
    text: line && Math.round(line.y),
    box: box && Math.round(box.top),
    isWhole:
      box !== null && box.top >= scroller.y - 1 && box.bottom <= scroller.y + scroller.height + 1,
  };
}

async function expectBeside(ctx, text, when) {
  const at = await look(ctx.page, text);
  ctx.expect(at.box !== null, `${when}: the box of "${text}" shows: ${JSON.stringify(at)}`);
  ctx.expect(
    Math.abs(at.box - at.text) <= BESIDE,
    `${when}: beside its text: ${JSON.stringify(at)}`,
  );
  return at;
}

/** Turns the wheel over the chat until the text is about `wanted` below the window's top. */
async function scrollTo(page, text, wanted = 350) {
  const scroller = await page.getByTestId("agent-chat-scroll").boundingBox();
  await page.mouse.move(scroller.x + 200, scroller.y + 200);
  for (let turn = 0; turn < 60; turn += 1) {
    const { y } = await inPage(page).getByText(text).boundingBox();
    if (Math.abs(y - wanted) < 30) break;
    await page.mouse.wheel(0, Math.max(-1500, Math.min(1500, y - wanted)));
    await page.waitForTimeout(80);
  }
  await page.waitForTimeout(400);
}

async function select(page, text) {
  const { height, x, y } = await inPage(page).getByText(text).boundingBox();
  await page.mouse.move(x + 1, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 220, y + height / 2, { steps: 10 });
  await page.mouse.up();
  await page.getByTestId("thread-start").waitFor({ timeout: UI_TIMEOUT_MS });
}

/** Where the box is in every frame of the first moments, to see it nowhere else in between. */
const watchBox = (page, text) =>
  page.evaluate(
    (quote) => {
      globalThis.seen = [];
      const started = performance.now();
      const step = () => {
        const frames = [...document.querySelectorAll("[data-thread-frame]")];
        const frame = frames.find((each) => each.innerText.includes(quote));
        if (frame && frame.style.opacity !== "0") {
          globalThis.seen.push(Math.round(frame.getBoundingClientRect().top));
        }
        if (performance.now() - started < 1_200) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    },
    text.slice(0, 20),
  );

async function start(ctx, text) {
  const { page } = ctx;
  await select(page, text);
  await watchBox(page, text);
  await page.getByTestId("thread-start").click();
  await activeBox(page).waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
  await page.waitForTimeout(1_300);
  const seen = await page.evaluate(() => globalThis.seen);
  return { min: Math.min(...seen), max: Math.max(...seen) };
}

async function attachElectron(ctx) {
  const { chromium } = await import("playwright");
  const browser = await chromium.connectOverCDP(process.env.ELECTRON_CDP);
  const page = browser.contexts()[0].pages()[0];
  const { httpUrl, serverId } = ctx.host();
  const endpoint = httpUrl.replace(/^https?:\/\//, "");
  const connection = {
    id: `direct:${endpoint}`,
    type: "directTcp",
    endpoint,
    password: ctx.password,
  };
  const now = new Date().toISOString();
  await declineArtifactsPlugin(page, [serverId]);
  await page.addInitScript(
    (hosts) => {
      localStorage.setItem("@paseo:e2e", "1");
      localStorage.setItem("@paseo:daemon-registry", JSON.stringify(hosts));
    },
    [
      {
        serverId,
        label: "probe",
        connections: [connection],
        preferredConnectionId: connection.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
  );
  ctx.page = page;
}

async function openChat(ctx, size) {
  const { page } = ctx;
  await page.setViewportSize(size);
  await page.goto(state.url, { waitUntil: "domcontentloaded" });
  await inPage(page).getByText("The attic holds").waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1_200);
}

export const steps = [
  {
    id: "start",
    label: "A thread on text far down a long page opens beside it, and scrolls with it",
    async run(ctx) {
      const dist = path.join(repoRoot, "packages/server/dist/server/server/page-tools");
      const { registerPageTools } = await import(path.join(dist, "tools.js"));
      const { PageStore } = await import(path.join(dist, "page-store.js"));
      const { client, home, httpUrl, serverId } = ctx.host();
      const dir = path.join(ctx.artifactsDir, "page");
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, "p.html"), PAGE);
      const handlers = new Map();
      registerPageTools({
        registerTool: (name, _config, handler) => handlers.set(name, handler),
        previewBrowser: { capture: async () => ({ kind: "failed", message: "x" }) },
        pageStore: new PageStore(home),
        resolveCallerCwd: () => dir,
      });
      const input = { title: "Rooms", path: "p.html" };
      const { content } = await handlers.get("show_page")(input);
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: "rooms",
      });
      const agent = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId: workspace.id,
        title: "Room agent",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "go",
        featureValues: {
          mockTimelineTurns: [
            [
              { type: "assistant_message", text: "Here are the rooms.", messageId: "m1" },
              {
                type: "tool_call",
                callId: "sp1",
                name: "show_page",
                status: "completed",
                error: null,
                detail: { type: "unknown", input, output: { content } },
              },
              { type: "assistant_message", text: "The page shows every room.", messageId: "m2" },
            ],
          ],
        },
      });
      await client.waitForAgentUpsert(agent.id, ({ status }) => status === "idle", 20_000);
      state.agentId = agent.id;
      state.url = `${httpUrl}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspace.id)}?open=agent:${encodeURIComponent(agent.id)}`;
      if (process.env.ELECTRON_CDP) await attachElectron(ctx);
      const { page } = ctx;
      await openChat(ctx, { width: 1600, height: 1000 });
      const text = sentence(19);
      await scrollTo(page, text);
      const seen = await start(ctx, text);
      await ctx.shot("start");
      const at = await expectBeside(ctx, text, "Just opened");
      ctx.expect(at.isWhole, "All of it is in view");
      ctx.expect(
        seen.min >= at.text - BESIDE * 2 && seen.max <= at.text + BESIDE * 2,
        `It was nowhere else before: ${JSON.stringify(seen)}, text at ${at.text}`,
      );
      for (const distance of [150, -250, 180, -300]) {
        await page.mouse.wheel(0, distance);
        await page.waitForTimeout(500);
        await expectBeside(ctx, text, `Scrolled by ${distance}`);
      }
      const browser = await page.evaluate(
        () =>
          /(Electron|Chrome)\/[\d.]+/.exec(
            navigator.userAgent.replace(/Chrome(?=.*Electron)/, ""),
          )[0],
      );
      return JSON.stringify({ browser, at, seen });
    },
  },
  {
    id: "sent",
    label: "It stays there when the question is sent",
    async run(ctx) {
      const { page } = ctx;
      const text = sentence(19);
      await activeBox(page).getByTestId("thread-input").fill("Which lamp is it?");
      await watchBox(page, text);
      await page.keyboard.press("Enter");
      await activeBox(page).getByTestId("thread-message-user").waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_300);
      const at = await expectBeside(ctx, text, "Sent");
      const seen = await page.evaluate(() => globalThis.seen);
      const range = { min: Math.min(...seen), max: Math.max(...seen) };
      ctx.expect(
        range.min >= at.text - BESIDE * 2 && range.max <= at.text + BESIDE * 2,
        `It did not jump: ${JSON.stringify(range)}, text at ${at.text}`,
      );
      const { threads } = await ctx.host().client.docThreadsRequest("doc_threads.list.request", {
        cwd: "",
        agentId: state.agentId,
        subjects: true,
      });
      state.threadId = threads[0].id;
      return JSON.stringify(range);
    },
  },
  {
    id: "height",
    label: "It goes with its text when parts above it open and close, also its own",
    async run(ctx) {
      const { page } = ctx;
      const text = sentence(19);
      const toggle = (number) =>
        inPage(page)
          .locator("body")
          .evaluate((_, id) => {
            const each = document.getElementById(id);
            each.open = !each.open;
          }, `part-${number}`);
      const trace = [];
      for (const numbers of [[18], [18], [2, 4, 6], [2, 4, 6], [1, 3, 5, 7, 9], [1, 3, 5, 7, 9]]) {
        for (const number of numbers) await toggle(number);
        await page.waitForTimeout(700);
        trace.push(await expectBeside(ctx, text, `Toggled ${numbers}`));
        await scrollTo(page, text);
        await expectBeside(ctx, text, `Toggled ${numbers}, scrolled back`);
        // The user picks the box, as the last thing before the page changes again.
        await activeBox(page).getByTestId("thread-message-user").click();
        await page.waitForTimeout(300);
      }
      await toggle(19);
      await page.waitForTimeout(700);
      const closed = await inPage(page).getByText("Part 19", { exact: true }).boundingBox();
      const { box } = await page.evaluate(() => ({
        box: document.querySelector("[data-thread-frame]").getBoundingClientRect().top,
      }));
      ctx.expect(
        Math.abs(box - closed.y) < 60,
        `Its part is closed: it stands at the part's title, ${closed.y}: ${box}`,
      );
      await ctx.shot("closed-part");
      await toggle(19);
      await page.waitForTimeout(700);
      await expectBeside(ctx, text, "Its part is open again");
      return JSON.stringify(trace);
    },
  },
  {
    id: "several",
    label: "Several threads on the page: each at its text, the new one first",
    async run(ctx) {
      const { page } = ctx;
      for (const number of [7, 23]) {
        const text = sentence(number);
        await scrollTo(page, text);
        const seen = await start(ctx, text);
        const at = await expectBeside(ctx, text, "Another one");
        ctx.expect(at.isWhole, "All of it is in view");
        ctx.expect(
          seen.max - seen.min <= BESIDE * 2,
          `It was nowhere else before: ${JSON.stringify(seen)}, text at ${at.text}`,
        );
        await activeBox(page).getByTestId("thread-input").fill(`And lamp ${number}?`);
        await page.keyboard.press("Enter");
        await activeBox(page)
          .getByTestId("thread-message-user")
          .waitFor({ timeout: UI_TIMEOUT_MS });
        await page.waitForTimeout(700);
        await expectBeside(ctx, text, "Sent");
      }
      for (const number of [19, 7, 23]) {
        await scrollTo(page, sentence(number));
        await expectBeside(ctx, sentence(number), "Scrolled to");
      }
      await ctx.shot("several");
      return "3 threads";
    },
  },
  {
    id: "saved",
    label: "After a reload a thread opens from the list beside its text",
    async run(ctx) {
      const { page } = ctx;
      await openChat(ctx, { width: 1600, height: 1000 });
      for (const number of [19, 7]) {
        const text = sentence(number);
        const { threads } = await ctx.host().client.docThreadsRequest("doc_threads.list.request", {
          cwd: "",
          agentId: state.agentId,
          subjects: true,
        });
        const { id } = threads.find(({ anchor }) => anchor.quote.startsWith(`Sentence ${number} `));
        await page.getByTestId("thread-list").first().click();
        await page.getByTestId(`thread-row-${id}`).click();
        await page.waitForTimeout(1_500);
        const at = await expectBeside(ctx, text, "Opened from the list");
        ctx.expect(at.isWhole, `All of it is in view: ${JSON.stringify(at)}`);
        await page.mouse.move(700, 400);
        await page.mouse.wheel(0, 120);
        await page.waitForTimeout(500);
        await expectBeside(ctx, text, "Scrolled");
      }
      await page.reload({ waitUntil: "domcontentloaded" });
      // At once, while the page still loads.
      const row = page.getByTestId("thread-list").first();
      await row.click({ timeout: 30_000 });
      await page.locator('[data-testid^="thread-row-"]').first().click();
      await page.waitForTimeout(2_500);
      const quote = await activeBox(page).getByTestId("thread-quote").innerText();
      const text = sentence(Number(/\d+/.exec(quote)[0]));
      const at = await expectBeside(ctx, text, "Opened while the page loads");
      ctx.expect(at.isWhole, `All of it is in view: ${JSON.stringify(at)}`);
      return "beside";
    },
  },
  {
    id: "narrow",
    label: "Without room beside the page it opens under the text, on a phone as a sheet",
    async run(ctx) {
      const { page } = ctx;
      await openChat(ctx, { width: 1000, height: 900 });
      const text = sentence(15);
      await scrollTo(page, text);
      await select(page, text);
      await page.getByTestId("thread-start").click();
      const popover = page.getByTestId("thread-popover");
      await popover.waitFor({ timeout: UI_TIMEOUT_MS });
      for (const distance of [0, 100, -160]) {
        await page.mouse.wheel(0, distance);
        await page.waitForTimeout(500);
        const line = await inPage(page).getByText(text).boundingBox();
        const box = await popover.boundingBox();
        ctx.expect(
          Math.abs(box.y - line.y - line.height) < 30,
          `Under the text: ${line.y + line.height}, ${box.y}`,
        );
      }
      await ctx.shot("narrow");
      await page.keyboard.press("Escape");
      await openChat(ctx, { width: 390, height: 844 });
      await scrollTo(page, text);
      await select(page, text);
      await page.getByTestId("thread-start").click();
      const field = page.getByTestId("thread-input");
      await field.waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(600);
      const { height, y } = await field.boundingBox();
      ctx.expect(y > 0 && y + height <= 844, `The field is in view: ${y}`);
      await ctx.shot("phone");
      return "under the text, sheet";
    },
  },
];
