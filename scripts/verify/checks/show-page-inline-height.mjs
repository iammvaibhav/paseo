import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const meta = {
  name: "show-page-inline-height",
  tier: "ui",
  hosts: 1,
  video: false,
  // A Mac with a mouse draws classic scrollbars, which take width from the page.
  showScrollbars: true,
  description:
    "An inline show_page page is as tall as its content and never scrolls vertically in its frame, so the chat is the only vertical scroll: trailing margins, <details>, late charts, wide tables, very tall pages with a height argument, 100vh and window.innerHeight pages, narrow and wide panes, both themes, growth above the reader, tab switches and row remounts. URL pages keep their own height and scroll, and the full-size viewer scrolls.",
};

const UI_TIMEOUT_MS = 30_000;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const rows = (count, cells) =>
  Array.from({ length: count }, (_, i) => `<tr>${cells(i)}</tr>`).join("");

// The shape of the page from the bug report: its last element is a paragraph with a bottom
// margin, which collapses out of <body>.
const REPORT_PAGE = `<style>h3{font-size:15px;margin:16px 0 5px}p{margin:5px 0 9px}summary{cursor:pointer;color:var(--paseo-accent)}details{margin:10px 0}td,th{text-align:left;padding:5px 8px 5px 0}</style>
<strong>Local <code>main</code> is current. The live branch is still behind.</strong>
<p><code>main</code> fast-forwarded: <code>0a609235e → 45ae574a2</code>. The custom branch started at <code>1db0b510b</code>, 194 ahead; now <code>4b3855522f</code>, 195 ahead. Customizations include editor setup, a lock file, tuning, alert tools and review skills.</p>
<h3>New worktrees check out every repo</h3>
<table><tr><th>Normal workspace creation</th><th>Result</th></tr>${rows(3, (i) => `<td>Updated main, step ${i + 1}</td><td>Detached at <code>4eed291c</code>, ${i} behind</td>`)}</table>
<h3>Nested repos</h3>
<details id="revisions"><summary>Updated revisions and held paths</summary><table>${rows(12, (i) => `<td>repo-${i + 1}</td><td>d58ebcb → 7f4b601</td>`)}</table><p>Nothing restarted.</p></details>
<h3>Why integration stopped</h3>
<p id="last"><code>.agents/skills/pr-review/themes.md</code> has 87 uncommitted additions. A merge preview also found conflicts in <code>.gitignore</code>, <code>CLAUDE.md</code> and <code>Makefile</code>. No merge, rebase, stash, push or PR.</p>`;

const LATE_CHART_PAGE = `<p>Deploys per week, drawn after the page has loaded</p>
<div id="chart"></div>
<p id="last">Source: deploy log</p>
<script>
  setTimeout(() => {
    paseo.chart("#chart", {
      xAxis: { type: "category", data: ["Mon", "Tue", "Wed"] },
      yAxis: { type: "value" },
      series: [{ type: "bar", data: [4, 7, 5] }],
    }).then(() => { document.body.dataset.drawn = "1"; });
  }, 1200);
</script>`;

const WIDE_PAGE = `<h3>Wide table without a wrapper</h3>
<table id="bare" style="white-space:nowrap">${rows(4, (r) => Array.from({ length: 24 }, (_, c) => `<td>row ${r} column ${c}</td>`).join(""))}</table>
<h3>Wide code block</h3>
<pre id="code"><code>${"const veryLongLine = 'x'; ".repeat(24)}</code></pre>
<h3>Wide table in a scroll wrapper</h3>
<div id="wrapped" style="overflow-x:auto"><table style="white-space:nowrap">${rows(4, (r) => Array.from({ length: 24 }, (_, c) => `<td>row ${r} column ${c}</td>`).join(""))}</table></div>
<p id="last">End of the wide page</p>`;

const LONG_PAGE = `<!doctype html><html><head><style>.sec{min-height:90px}</style></head><body>
<p><a id="toc" href="#sec-150">Jump to section 150</a></p>
<details id="more"><summary>More</summary><div style="height:400px">Notes</div></details>
${Array.from({ length: 300 }, (_, i) => `<section class="sec" id="sec-${i + 1}"><h3>Section ${i + 1}</h3><p>Evidence and timing for section ${i + 1}.</p></section>`).join("\n")}
<p id="last">End of the long page</p>
</body></html>`;

// Every way a page ties its height to the frame it is in, plus content below it.
const VIEWPORT_PAGE = `<style>
  body{min-height:100vh}
  .shell{min-height:100vh}
  .hero{height:100vh;background:var(--paseo-surface-1)}
  .half{height:50vh}
</style>
<div class="shell"><section class="hero">100vh hero</section><section class="half">50vh</section>
<div id="scripted">Filled later</div></div>
<p id="last">Below the viewport sections</p>
<script>setTimeout(() => { document.getElementById("scripted").style.minHeight = "100vh"; }, 400);</script>`;

const LOOP_PAGE = `<div id="grow">Always 60px taller than its window</div>
<p id="last">Below the loop</p>
<script>
  const grow = document.getElementById("grow");
  const fit = () => { grow.style.height = window.innerHeight + 60 + "px"; };
  addEventListener("resize", fit);
  fit();
</script>`;

// Appends rows faster than the frame settles, then stops: an ordinary page that builds itself.
const PROGRESSIVE_PAGE = `<div id="list"></div><p id="last">0</p>
<script>
  let added = 0;
  const timer = setInterval(() => {
    const row = document.createElement("div");
    row.style.height = "40px";
    row.textContent = "row " + ++added;
    document.getElementById("list").append(row);
    document.getElementById("last").textContent = added;
    if (added === 60) { clearInterval(timer); document.body.dataset.drawn = "1"; }
  }, 60);
</script>`;

// Grows when a step tells it to.
const ABOVE_PAGE = `<div id="content" style="height:200px">Just above the newest page</div>
<p id="last">End of the page above</p>`;

const TAIL_PAGE = `<div style="height:1400px">Newest page</div>
<details id="more"><summary>More</summary><div style="height:400px">Notes</div></details>
<p id="last">End of the newest page</p>`;

const URL_APP = `<!doctype html><body style="margin:0;font:14px sans-serif;background:#223;color:#eee"><h1>Running app</h1>${Array.from({ length: 60 }, (_, i) => `<p>App row ${i + 1}</p>`).join("")}<p id="last">App end</p></body>`;

const PAGES = [
  // SHOW_PAGE_HTML_FILE swaps in a real page for a one-off run: id="last" on its last element,
  // id="revisions" on a <details>.
  { key: "report", title: "Checkout report", html: REPORT_PAGE },
  { key: "chart", title: "Late chart", html: LATE_CHART_PAGE },
  { key: "wide", title: "Wide content", html: WIDE_PAGE },
  { key: "long", title: "Long page", html: LONG_PAGE, height: 480 },
  { key: "viewport", title: "Viewport units", html: VIEWPORT_PAGE },
  { key: "progressive", title: "Progressive list", html: PROGRESSIVE_PAGE },
];
const LOOP_TITLE = "Endless growth";
const URL_TITLE = "Embedded app";
const ABOVE_TITLE = "Page above";
const TAIL_TITLE = "Newest page";

const state = { workspaceId: null, agentId: null, siblingIds: [], app: null, failures: [] };

function observe(ctx, condition, message) {
  if (condition) return true;
  state.failures.push(message);
  ctx.log(`✗ ${message}`);
  return false;
}

/** Fails the step with every expectation it missed, so one red run shows every bug. */
function settle(ctx) {
  const failures = state.failures.splice(0);
  ctx.expect(failures.length === 0, `failures:\n  - ${failures.join("\n  - ")}`);
}

/** Prompts with short answers: the chat folds an answer that is followed by more agent work. */
function filler(prefix, count) {
  const items = [];
  for (let i = 1; i <= count; i++) {
    items.push({ type: "user_message", text: `Prompt ${prefix} ${i}` });
    items.push({
      type: "assistant_message",
      messageId: `${prefix}-${i}`,
      text: `### ${prefix} ${i}\n\n- One observation\n- Another observation`,
    });
  }
  return items;
}

function pageCall(callId, input) {
  return {
    type: "tool_call",
    callId,
    name: "show_page",
    status: "completed",
    error: null,
    detail: { type: "unknown", input, output: { ok: true } },
  };
}

const frameSelector = (title) => `iframe[data-testid="show-page-frame"][title="${title}"]`;
const scroller = (page) => page.locator('[data-testid="agent-chat-scroll"]:visible').first();

/** Brings a page into the chat's viewport (rows far away are unmounted) and lets it settle. */
async function showFrame(page, title, { settleMs = 600 } = {}) {
  const frame = page.locator(frameSelector(title));
  const chat = scroller(page);
  await chat.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  // Only a reader's upward scroll stops the chat from following its newest message.
  await wheelChat(page, -60);
  const deadline = Date.now() + UI_TIMEOUT_MS;
  let deltaY = -900;
  while ((await frame.count()) === 0) {
    if (Date.now() > deadline) throw new Error(`page ${title} is not in the chat`);
    if ((await chatTop(page)) === 0) deltaY = 900;
    await wheelChat(page, deltaY);
  }
  await frame.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.frameLocator(frameSelector(title)).locator("#last").waitFor({ state: "attached" });
  await page.waitForTimeout(settleMs);
  return frame;
}

/** A reader's wheel in the chat's own gutter, never over a page. */
async function wheelChat(page, deltaY) {
  const box = await scroller(page).boundingBox();
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.wheel(0, deltaY);
  await page.waitForTimeout(150);
}

/** How much of a page its frame hides, and whether anything in it can scroll vertically. */
async function readFit(page, title) {
  return page
    .frameLocator(frameSelector(title))
    .locator("body")
    .evaluate((body) => {
      const root = document.documentElement;
      const last = document.getElementById("last");
      const bottom =
        last.getBoundingClientRect().bottom + parseFloat(getComputedStyle(last).marginBottom);
      const before = [root.scrollTop, body.scrollTop];
      const restingBottom = bottom + root.scrollTop + body.scrollTop;
      root.scrollTop = 1e6;
      body.scrollTop = 1e6;
      const scrolled = root.scrollTop + body.scrollTop;
      [root.scrollTop, body.scrollTop] = before;
      return {
        frame: window.innerHeight,
        width: window.innerWidth,
        content: Math.round(restingBottom * 10) / 10,
        scrolled,
        scrollbar: window.innerWidth - body.clientWidth,
      };
    });
}

async function expectFits(ctx, title, label = title, { slack = 24 } = {}) {
  const fit = await readFit(ctx.page, title);
  ctx.log(`${label}: ${JSON.stringify(fit)}`);
  observe(ctx, fit.content <= fit.frame + 0.5, `${label}: ${fit.content - fit.frame}px hidden`);
  observe(ctx, fit.scrolled === 0, `${label}: scrolls ${fit.scrolled}px inside its frame`);
  observe(ctx, fit.scrollbar === 0, `${label}: ${fit.scrollbar}px vertical scrollbar`);
  observe(
    ctx,
    fit.frame - fit.content <= slack,
    `${label}: ${fit.frame - fit.content}px of blank frame below the page`,
  );
  return fit;
}

/**
 * Every top edge a page's frame was painted at over a period. The chat corrects its offset
 * after layout and before paint, so a value counts once two paints in a row show it.
 */
async function samplePaintedTops(page, title, durationMs) {
  return page.locator(frameSelector(title)).evaluate(
    (element, duration) =>
      new Promise((resolve) => {
        const tops = new Set();
        const start = performance.now();
        let previous = null;
        const sample = () => {
          const top = Math.round(element.getBoundingClientRect().y);
          if (top === previous) tops.add(top);
          previous = top;
          if (performance.now() - start > duration) resolve([...tops]);
          else requestAnimationFrame(() => setTimeout(sample, 0));
        };
        requestAnimationFrame(() => setTimeout(sample, 0));
      }),
    durationMs,
  );
}

async function readPaintedTop(page, title) {
  const tops = await samplePaintedTops(page, title, 100);
  return tops.at(-1);
}

/** Opens a sibling agent's tab from the sidebar, whose agent list is already expanded. */
async function openSibling(page, n) {
  const id = state.siblingIds[n - 1];
  await page
    .locator(`[data-testid^="sidebar-workspace-agent-row-"][data-testid$="-${id}"]`)
    .first()
    .click();
  await page.getByText(`sibling ${n} 1`, { exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
  await page.waitForTimeout(500);
}

async function openPagesTab(page) {
  await page
    .getByTestId("workspace-pane-main")
    .locator('[data-testid^="workspace-tab-"]')
    .filter({ hasText: "Inline pages" })
    .first()
    .click();
}

const chatTop = (page) => scroller(page).evaluate((element) => Math.round(element.scrollTop));

export const steps = [
  {
    id: "seed",
    label: "Seed a chat with ordinary, tall, viewport-sized and embedded pages",
    narrate: "One chat shows a report, a late chart, wide tables, a long page and a running app.",
    async run(ctx) {
      state.app = http.createServer((_request, response) => {
        response.setHeader("content-type", "text/html");
        response.end(URL_APP);
      });
      await new Promise((resolve) => state.app.listen(0, "127.0.0.1", resolve));
      state.app.unref();
      const override = process.env.SHOW_PAGE_HTML_FILE;
      if (override) PAGES[0].html = await fsp.readFile(override, "utf8");
      const client = ctx.host().client;
      const dir = path.join(ctx.artifactsDir, "show-page-inline-height");
      await fsp.mkdir(dir, { recursive: true });
      const workspace = await client.createWorkspace({
        source: { kind: "directory", path: dir },
        title: "Inline page height",
      });
      state.workspaceId = workspace.workspace?.id;
      const timeline = filler("intro", 3);
      for (const { key, title, html, height } of PAGES) {
        timeline.push(
          pageCall(`inline-${key}`, height ? { title, html, height } : { title, html }),
        );
        // The chat always mounts its last rows (60 plus overscan); past them a row can unmount.
        timeline.push(...filler(`after ${key}`, key === "long" ? 60 : 3));
      }
      timeline.push(pageCall("inline-loop", { title: LOOP_TITLE, html: LOOP_PAGE }));
      timeline.push(...filler("after loop", 3));
      const url = `http://127.0.0.1:${state.app.address().port}/`;
      timeline.push(pageCall("inline-url", { title: URL_TITLE, url, height: 300 }));
      timeline.push(...filler("tail", 3));
      timeline.push(pageCall("inline-above", { title: ABOVE_TITLE, html: ABOVE_PAGE }));
      timeline.push(...filler("after above", 1));
      timeline.push(pageCall("inline-tail", { title: TAIL_TITLE, html: TAIL_PAGE }));
      const seed = async (title, turns) => {
        const agent = await client.createAgent({
          provider: "mock",
          cwd: dir,
          workspaceId: state.workspaceId,
          title,
          modeId: "load-test",
          model: "e2e-fast-stream",
          initialPrompt: "Show me",
          featureValues: { mockTimelineTurns: turns },
        });
        await client.waitForAgentUpsert(agent.id, (s) => s.status === "idle", 20_000);
        return agent.id;
      };
      state.agentId = await seed("Inline pages", [timeline, filler("meanwhile", 6)]);
      // A pane keeps three tabs mounted, so opening all three siblings unloads the chat.
      state.siblingIds = [];
      for (const n of [1, 2, 3]) {
        state.siblingIds.push(await seed(`Sibling ${n}`, [filler(`sibling ${n}`, 1)]));
      }
      const page = ctx.page;
      await page.addInitScript(() => {
        globalThis.__PASEO_E2E_WEB_PARTIAL_VIRTUALIZATION_THRESHOLD = 12;
        globalThis.__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS = 4;
      });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.emulateMedia({ colorScheme: "dark" });
      const host = ctx.host();
      await page.goto(
        `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(state.agentId)}`,
        { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS },
      );
      return `agent ${state.agentId}; pages from ${path.relative(repoRoot, dir)}`;
    },
  },
  {
    id: "follow",
    label: "Scrolling up over the newest page stops the chat from following it",
    narrate: "The chat follows its newest page until the reader scrolls up over that page.",
    async run(ctx) {
      const page = ctx.page;
      const frame = page.frameLocator(frameSelector(TAIL_TITLE));
      await frame.locator("#last").waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_500);
      const pageTop = () => readPaintedTop(page, TAIL_TITLE);
      const bottom = await pageTop();
      const box = await scroller(page).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + 200);
      await page.mouse.wheel(0, -300);
      await page.waitForTimeout(500);
      // The page above builds itself while the reader reads; none of it may move this one.
      const chatBefore = await chatTop(page);
      await page
        .frameLocator(frameSelector(ABOVE_TITLE))
        .locator("#content")
        .evaluate((content) => {
          let added = 0;
          const timer = setInterval(() => {
            added += 1;
            content.style.height = `${200 + added * 40}px`;
            if (added === 30) clearInterval(timer);
          }, 60);
        });
      const painted = await samplePaintedTops(page, TAIL_TITLE, 3_000);
      const grown = (await chatTop(page)) - chatBefore;
      observe(ctx, grown >= 1_200, `the page above grew 1200px and the chat moved by ${grown}px`);
      observe(ctx, painted.length === 1, `growth above moved the page: ${painted.join(", ")}`);
      const up = await pageTop();
      observe(ctx, up === bottom + 300, `wheel up moved the page ${bottom} -> ${up}`);
      // The chat lays out again. A chat that still follows goes back to its end.
      await frame.locator("#more").evaluate((node) => {
        node.open = true;
      });
      await page.waitForTimeout(600);
      const after = await pageTop();
      observe(ctx, after === up, `the next layout moved the reader ${up} -> ${after}`);
      settle(ctx);
    },
  },
  {
    id: "report",
    label: "A page like the reported one shows in full",
    narrate: "The report is as tall as its content: no scrollbar, no hidden line.",
    async run(ctx) {
      await showFrame(ctx.page, "Checkout report");
      await ctx.shot("after");
      await ctx.shot("report-dark");
      await expectFits(ctx, "Checkout report");
      settle(ctx);
    },
  },
  {
    id: "details",
    label: "Opening and closing <details> resizes the frame",
    narrate: "The frame grows with the opened section and shrinks back when it closes.",
    async run(ctx) {
      const page = ctx.page;
      const frame = page.frameLocator(frameSelector("Checkout report"));
      const closed = await readFit(page, "Checkout report");
      await frame.locator("#revisions summary").click();
      await page.waitForTimeout(400);
      const open = await expectFits(ctx, "Checkout report", "details open");
      observe(ctx, open.frame > closed.frame + 200, `opened: ${closed.frame} -> ${open.frame}`);
      await ctx.shot("details-open");
      await frame.locator("#revisions summary").click();
      await page.waitForTimeout(400);
      const again = await expectFits(ctx, "Checkout report", "details closed");
      observe(ctx, again.frame === closed.frame, `closed: ${closed.frame} -> ${again.frame}`);
      settle(ctx);
    },
  },
  {
    id: "late",
    label: "A chart drawn late and a list that builds itself grow the frame",
    narrate: "Content that arrives after load is measured too.",
    async run(ctx) {
      const page = ctx.page;
      for (const title of ["Late chart", "Progressive list"]) {
        await showFrame(page, title);
        await page
          .frameLocator(frameSelector(title))
          .locator("body[data-drawn]")
          .waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
        await page.waitForTimeout(2_000);
        await expectFits(ctx, title);
      }
      settle(ctx);
    },
  },
  {
    id: "wide",
    label: "Wide tables and code scroll sideways, not down",
    narrate: "Wide content keeps its horizontal scroll inside the page.",
    async run(ctx) {
      const page = ctx.page;
      await showFrame(page, "Wide content");
      // The page's own horizontal scrollbar sits below the content.
      await expectFits(ctx, "Wide content");
      const frame = page.frameLocator(frameSelector("Wide content"));
      const offsets = () =>
        frame.locator("body").evaluate((body) => ({
          bare: body.scrollLeft + document.documentElement.scrollLeft,
          code: document.getElementById("code").scrollLeft,
          wrapped: document.getElementById("wrapped").scrollLeft,
        }));
      for (const id of ["bare", "code", "wrapped"]) {
        await frame.locator(`#${id}`).hover({ position: { x: 60, y: 20 } });
        await page.mouse.wheel(300, 0);
        await page.waitForTimeout(400);
        const moved = await offsets();
        observe(ctx, moved[id] > 100, `${id} did not scroll sideways: ${JSON.stringify(moved)}`);
      }
      await ctx.shot("wide");
      settle(ctx);
    },
  },
  {
    id: "long",
    label:
      "A 30,000 px page with a height argument is not capped; its links and wheel move the chat",
    narrate: "A very long page has no scroll of its own. The wheel over it scrolls the chat.",
    async run(ctx) {
      const page = ctx.page;
      const element = await showFrame(page, "Long page");
      const fit = await expectFits(ctx, "Long page");
      observe(ctx, fit.frame > 20_000, `frame is ${fit.frame}px tall`);
      const before = await chatTop(page);
      const box = await scroller(page).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 700);
      await page.waitForTimeout(500);
      const down = await chatTop(page);
      observe(ctx, down === before + 700, `wheel down moved the chat ${before} -> ${down}`);
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(500);
      const up = await chatTop(page);
      observe(ctx, up === down - 400, `wheel up moved the chat ${down} -> ${up}`);
      await ctx.shot("long-middle");
      await element.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(200);
      await page.frameLocator(frameSelector("Long page")).locator("#toc").click();
      await page.waitForTimeout(800);
      const target = await page
        .frameLocator(frameSelector("Long page"))
        .locator("#sec-150")
        .boundingBox();
      observe(
        ctx,
        target.y > 0 && target.y < 900,
        `in-page link left section 150 at y=${Math.round(target.y)}`,
      );
      settle(ctx);
    },
  },
  {
    id: "tab-switch",
    label: "Leaving the tab inside a long page and coming back keeps the place",
    narrate: "The reader's place in the page is the chat's own scroll, kept across tabs.",
    async run(ctx) {
      const page = ctx.page;
      const section = page.frameLocator(frameSelector("Long page")).locator("#sec-150");
      const before = await section.boundingBox();
      const toggle = page.locator(
        `[data-testid^="sidebar-workspace-agents-toggle-"][data-testid$=":${state.workspaceId}"]`,
      );
      if ((await toggle.count()) > 0) await toggle.first().click();
      await openSibling(page, 1);
      await openPagesTab(page);
      await page.waitForTimeout(1_000);
      const after = await section.boundingBox();
      observe(
        ctx,
        after && Math.abs(after.y - before.y) <= 2,
        `section 150 moved from y=${before.y} to y=${after?.y}`,
      );
      settle(ctx);
    },
  },
  {
    id: "unloaded",
    label: "A chat unloaded by three other tabs reopens at the reader's place in the long page",
    narrate: "Three other tabs unload the chat. It reopens where the reader was, not at its end.",
    async run(ctx) {
      const page = ctx.page;
      const frame = page.locator(frameSelector("Long page"));
      const section = page.frameLocator(frameSelector("Long page")).locator("#sec-150");
      const loadedAt = () => section.evaluate(() => performance.timeOrigin);
      const before = {
        top: await readPaintedTop(page, "Long page"),
        section: Math.round((await section.boundingBox()).y),
        loadedAt: await loadedAt(),
      };
      for (const n of [1, 2, 3]) await openSibling(page, n);
      ctx.expect((await frame.count()) === 0, "the chat is still loaded after three other tabs");
      // Messages that arrive meanwhile also push the page out of the chat's opening window.
      await ctx.host().client.sendMessage(state.agentId, "Anything new?");
      await page.waitForTimeout(3_000);

      await openPagesTab(page);
      await frame.waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
      // Long enough for the late chart above to shrink its frame and grow it again.
      const painted = await samplePaintedTops(page, "Long page", 4_000);
      const after = Math.round((await section.boundingBox()).y);
      ctx.log(`page top ${before.top} -> ${painted.join(", ")}; section 150 at ${after}`);
      observe(ctx, (await loadedAt()) !== before.loadedAt, "the page was never unloaded");
      observe(ctx, Math.abs(after - before.section) <= 2, `section ${before.section} -> ${after}`);
      observe(
        ctx,
        painted.every((top) => Math.abs(top - before.top) <= 2),
        `the page moved while it loaded: ${before.top} -> ${painted.join(", ")}`,
      );
      await ctx.shot("reopened");

      const jump = page.getByTestId("scroll-to-bottom-button");
      ctx.expect(await jump.isVisible(), "no jump-to-latest button over the reader's place");
      await jump.click();
      await page.getByText("meanwhile 6", { exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(800);
      for (const n of [1, 2, 3]) await openSibling(page, n);
      await openPagesTab(page);
      await page.getByText("meanwhile 6", { exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(3_000);
      const fromEnd = await scroller(page).evaluate((element) =>
        Math.round(element.scrollHeight - element.clientHeight - element.scrollTop),
      );
      observe(ctx, fromEnd <= 1, `a chat left at its end reopened ${fromEnd}px above it`);
      settle(ctx);
    },
  },
  {
    id: "growth",
    label: "A page that grows above the reader does not move the text",
    narrate: "A section opens in a page above the viewport; the text being read stays put.",
    async run(ctx) {
      const page = ctx.page;
      const element = await showFrame(page, "Long page");
      await element.evaluate((node) => node.scrollIntoView({ block: "end" }));
      await page.waitForTimeout(300);
      // Past the page's row and its spacing: a row still on screen keeps its own top instead.
      await wheelChat(page, 800);
      const reading = page.getByText("Prompt after long 3", { exact: true });
      const before = (await reading.boundingBox()).y;
      const details = page.frameLocator(frameSelector("Long page")).locator("#more");
      await details.evaluate((node) => {
        node.open = true;
      });
      await page.waitForTimeout(600);
      const after = (await reading.boundingBox()).y;
      observe(ctx, Math.abs(after - before) <= 2, `the text moved from y=${before} to y=${after}`);
      await expectFits(ctx, "Long page", "long page, details open");
      settle(ctx);
    },
  },
  {
    id: "remount",
    label: "A page whose row was unmounted comes back at its height",
    narrate: "Scroll far away and back: the row does not start small and jump.",
    async run(ctx) {
      const page = ctx.page;
      const before = await readFit(page, "Long page");
      await scroller(page).evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await page.waitForTimeout(800);
      const mounted = await page.locator(frameSelector("Long page")).count();
      ctx.expect(mounted === 0, "the long page's row is still mounted at the end of the chat");
      await page.evaluate((selector) => {
        window.__mountHeights = [];
        new MutationObserver(() => {
          const node = document.querySelector(selector);
          if (node) window.__mountHeights.push(node.getBoundingClientRect().height);
        }).observe(document.body, { childList: true, subtree: true });
      }, frameSelector("Long page"));
      const longPage = page.locator(frameSelector("Long page"));
      const deadline = Date.now() + UI_TIMEOUT_MS;
      while ((await longPage.count()) === 0 && Date.now() < deadline) await wheelChat(page, -500);
      await page.waitForTimeout(1_000);
      const heights = await page.evaluate(() => window.__mountHeights);
      observe(ctx, heights[0] === before.frame, `came back at ${heights[0]}, was ${before.frame}`);
      // The kit reopens the section the reader had open.
      await expectFits(ctx, "Long page", "long page, remounted");
      settle(ctx);
    },
  },
  {
    id: "viewport-units",
    label: "Pages sized to their window settle at a finite height",
    narrate: "100vh sections get a fixed height, and a page that grows with its frame is stopped.",
    async run(ctx) {
      const page = ctx.page;
      await showFrame(page, "Viewport units", { settleMs: 1_500 });
      const fit = await expectFits(ctx, "Viewport units");
      observe(ctx, fit.frame < 3_000, `100vh page is ${fit.frame}px tall`);
      await ctx.shot("viewport-units");
      // The kit withholds a few growth steps, a second each, before it stops the page.
      const loop = await showFrame(page, LOOP_TITLE, { settleMs: 2_000 });
      const deadline = Date.now() + 15_000;
      while ((await loop.boundingBox()).height !== 640 && Date.now() < deadline) {
        await page.waitForTimeout(250);
      }
      const first = (await loop.boundingBox()).height;
      await page.waitForTimeout(1_500);
      const second = (await loop.boundingBox()).height;
      observe(ctx, first === 640 && second === 640, `endless page: ${first} -> ${second}px`);
      // Stopped, it hides content, so this one page scrolls.
      const { scrolled } = await readFit(page, LOOP_TITLE);
      observe(ctx, scrolled > 0, "the stopped page hides content that cannot be reached");
      settle(ctx);
    },
  },
  {
    id: "url",
    label: "A running app keeps its given height and its own scroll",
    narrate: "An embedded app cannot report its height, so it stays 300 pixels and scrolls.",
    async run(ctx) {
      const page = ctx.page;
      const element = await showFrame(page, URL_TITLE);
      observe(ctx, (await element.boundingBox()).height === 300, "url page is not 300px tall");
      const { scrolled } = await readFit(page, URL_TITLE);
      observe(ctx, scrolled > 500, `url page scrolls ${scrolled}px`);
      settle(ctx);
    },
  },
  {
    id: "widths",
    label: "Phone width, wide pane and light theme",
    narrate: "At every width, and in the light theme, each page still shows in full.",
    async run(ctx) {
      const page = ctx.page;
      for (const [width, scheme] of [
        [1680, "dark"],
        [390, "dark"],
        [1280, "light"],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(800);
        for (const title of ["Long page", "Wide content", "Checkout report"]) {
          await showFrame(page, title);
          await expectFits(ctx, title, `${title} at ${width} ${scheme}`);
        }
        await ctx.shot(`report-${width}-${scheme}`);
      }
      settle(ctx);
    },
  },
  {
    id: "viewer",
    label: "The full-size viewer still scrolls",
    narrate: "In the full-size viewer the page scrolls in the window.",
    async run(ctx) {
      const page = ctx.page;
      await showFrame(page, "Long page");
      await page
        .locator('[data-testid="show-page-card"]')
        .filter({ hasText: "Long page" })
        .first()
        .getByTestId("show-page-full-size")
        .click();
      const viewer = page.frameLocator('[data-testid="show-page-full-size-frame"]');
      await viewer.locator("#last").waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(800);
      await page.mouse.move(640, 450);
      await page.mouse.wheel(0, 900);
      await page.waitForTimeout(400);
      const offset = await viewer.locator("html").evaluate((root) => root.scrollTop);
      observe(ctx, offset === 900, `the viewer scrolled to ${offset}`);
      await ctx.shot("viewer");
      await page.getByTestId("show-page-full-size-close").click();
      state.app.close();
      settle(ctx);
    },
  },
];
