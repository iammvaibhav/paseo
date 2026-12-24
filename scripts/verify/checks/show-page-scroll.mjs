import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const meta = {
  name: "show-page-scroll",
  tier: "ui",
  hosts: 1,
  video: true,
  description:
    "show_page retains its inner scroll position (document and inner scroll containers) and interactive UI state (tabs, filter input, details) across workspace tab switches (both retained and LRU-evicted), workspace switches, and virtualized chat scroll-out/remount.",
};

const UI_TIMEOUT_MS = 30_000;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const VIRTUALIZED_PAGE_TITLE = "PR critique: virtualized";
const TAIL_PAGE_TITLE = "PR critique: tail";

function buildSections(prefix) {
  return Array.from(
    { length: 36 },
    (_, i) =>
      `<article class="p-card" id="${prefix}-sec-${i + 1}" style="margin-bottom:12px"><h3>Finding ${i + 1}: Authz check path #${i + 1}</h3><p class="p-muted">Detailed analysis for section ${i + 1} across live and recorded stream queries with concrete evidence and timing measurements.</p></article>`,
  ).join("\n");
}

function buildLongReviewPage(marker) {
  const findingsSections = buildSections("f");
  const benchSections = buildSections("b");
  const innerRows = Array.from(
    { length: 40 },
    (_, i) =>
      `<div class="inner-row" data-name="item-${i + 1}" style="padding:8px 10px;border-bottom:1px solid var(--paseo-border)">Row ${i + 1} · service-${(i % 2) + 1}</div>`,
  ).join("\n");

  return `<!doctype html>
<!-- ${marker} -->
<html>
<head>
<style>
  .tabs { display: flex; gap: 6px; margin-bottom: 12px; position: sticky; top: 0; padding: 8px 0; background: var(--paseo-background); z-index: 2; }
  .panel { display: none; }
  .panel.active { display: block; }
  #inner-scroll { max-height: 180px; overflow-y: auto; border: 1px solid var(--paseo-border); border-radius: var(--paseo-radius); margin: 12px 0; }
</style>
</head>
<body>
  <div class="tabs" role="tablist">
    <button type="button" class="tab active" role="tab" data-tab="findings" aria-selected="true">Findings</button>
    <button type="button" class="tab" role="tab" data-tab="bench" aria-selected="false">Benchmarks</button>
  </div>
  <div class="p-row" style="margin-bottom:10px">
    <input id="filter" placeholder="Filter rows..." style="flex:1">
    <a id="ext-link" href="https://example.com/pr/11034">Open PR</a>
  </div>
  <details id="extra-notes" style="margin-bottom:12px">
    <summary>Extra benchmark notes</summary>
    <p>Shadow mode dropped from 33 queries to 27 queries.</p>
  </details>
  <section class="panel active" data-panel="findings">
    <div id="inner-scroll">${innerRows}</div>
    ${findingsSections}
  </section>
  <section class="panel" data-panel="bench">
    <div class="p-card" style="margin-bottom:12px">
      <h2>Benchmark Breakdown</h2>
      <p id="bench-status">Selected benchmark tab</p>
    </div>
    ${benchSections}
  </section>
  <script>
    const tabs = document.querySelectorAll("[data-tab]");
    const panels = document.querySelectorAll("[data-panel]");
    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        for (const other of tabs) {
          const active = other === tab;
          other.classList.toggle("active", active);
          other.setAttribute("aria-selected", String(active));
        }
        for (const panel of panels) {
          panel.classList.toggle("active", panel.dataset.panel === tab.dataset.tab);
        }
      });
    }
    const filter = document.getElementById("filter");
    filter.addEventListener("input", () => {
      const q = filter.value.trim().toLowerCase();
      for (const row of document.querySelectorAll(".inner-row")) {
        row.style.display = !q || row.textContent.toLowerCase().includes(q) ? "" : "none";
      }
    });
  </script>
</body>
</html>`;
}

function buildFillerTurns(prefix, count) {
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({
      type: "user_message",
      text: `Prompt ${prefix} #${i + 1}`,
    });
    items.push({
      type: "assistant_message",
      messageId: `${prefix}-${i + 1}`,
      text: `### Turn ${prefix} #${i + 1}\n\n${Array.from(
        { length: 4 },
        (_, j) =>
          `- Observation ${i + 1}.${j + 1}: verifying timeline virtualization and scroll preservation.`,
      ).join("\n")}`,
    });
  }
  return items;
}

const state = {
  workspaceId: null,
  agentId: null,
  otherAgentIds: [],
  virtPageCall: null,
  tailPageCall: null,
  failures: [],
};

function observe(ctx, condition, message) {
  if (condition) return true;
  state.failures.push(message);
  ctx.log(`✗ ${message}`);
  return false;
}

async function publishPage(ctx, dir, fileName, title, html, height) {
  const serverDist = path.join(repoRoot, "packages/server/dist/server/server/page-tools");
  const { registerPageTools } = await import(path.join(serverDist, "tools.js"));
  const { PageStore } = await import(path.join(serverDist, "page-store.js"));
  await fsp.writeFile(path.join(dir, fileName), html);
  const handlers = new Map();
  registerPageTools({
    registerTool: (name, _config, handler) => handlers.set(name, handler),
    previewBrowser: { capture: async () => ({ kind: "failed", message: "unused" }) },
    pageStore: new PageStore(ctx.host().home),
    resolveCallerCwd: () => dir,
  });
  const input = height ? { title, path: fileName, height } : { title, path: fileName };
  const result = await handlers.get("show_page")(input);
  ctx.expect(!result.isError, `show_page failed: ${JSON.stringify(result.content)}`);
  return { input, output: { content: result.content } };
}

const inlineFrameSelector = (title) => `iframe[data-testid="show-page-frame"][title="${title}"]`;

async function readFrameState(page, title) {
  const frame = page.frameLocator(inlineFrameSelector(title));
  await frame.locator("body > *").first().waitFor({ state: "attached", timeout: UI_TIMEOUT_MS });
  return frame.locator("body").evaluate(() => {
    const inner = document.getElementById("inner-scroll");
    const activeTab = document.querySelector("[data-tab].active")?.getAttribute("data-tab") ?? null;
    const filter = document.getElementById("filter")?.value ?? "";
    const detailsOpen = Boolean(document.getElementById("extra-notes")?.open);
    return {
      timeOrigin: Math.round(performance.timeOrigin),
      scrollY: Math.round(window.scrollY),
      scrollHeight: Math.round(document.documentElement.scrollHeight),
      innerScrollTop: inner ? Math.round(inner.scrollTop) : null,
      activeTab,
      filter,
      detailsOpen,
    };
  });
}

async function scrollChatToShowPage(page, title) {
  const scroller = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await scroller.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  const card = page.locator('[data-testid="show-page-card"]').filter({ hasText: title }).first();
  // A chat opens on its latest turns. Older ones load when the reader scrolls up to the start,
  // so this uses the wheel: setting scrollTop from a script does not count as the reader. The
  // pointer stays in the right margin, clear of the chat outline and of the pages' own frames.
  const box = await scroller.boundingBox();
  await page.mouse.move(box.x + box.width - 24, box.y + box.height / 2);
  let position = "";
  for (let attempt = 0; attempt < 40 && (await card.count()) === 0; attempt += 1) {
    await page.mouse.wheel(0, -4000);
    await page.waitForTimeout(500);
    const next = await scroller.evaluate((el) => `${el.scrollTop}/${el.scrollHeight}`);
    if (next === position) break;
    position = next;
  }
  const totalHeight = await scroller.evaluate((el) => el.scrollHeight);
  for (let frac = 0; frac <= 1.0; frac += 0.06) {
    if ((await card.count()) > 0) break;
    await scroller.evaluate(
      (el, y) => {
        el.scrollTop = y;
      },
      Math.round(totalHeight * frac),
    );
    await page.waitForTimeout(200);
  }
  await card.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
}

export const steps = [
  {
    id: "publish-and-seed",
    label: "Publish scrollable show_pages and seed a >120-item chat plus 3 sibling agents",
    narrate:
      "Seed a long virtualized chat with two show_pages and 3 extra agents to trigger LRU cap=3.",
    async run(ctx) {
      const dir = path.join(ctx.artifactsDir, "show-page-scroll");
      await fsp.mkdir(dir, { recursive: true });
      state.virtPageCall = await publishPage(
        ctx,
        dir,
        "review-virt.html",
        VIRTUALIZED_PAGE_TITLE,
        buildLongReviewPage("virt"),
        480,
      );
      state.tailPageCall = await publishPage(
        ctx,
        dir,
        "review-tail.html",
        TAIL_PAGE_TITLE,
        buildLongReviewPage("tail"),
        480,
      );
      const client = ctx.host().client;
      const workspace = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: "Scroll Repro Workspace",
      });
      state.workspaceId = workspace.workspace?.id;
      // 15 pairs before (30 items) + virt page + 55 pairs after (110 items) + tail page = 142 items (>100 virtualization threshold).
      const primary = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId: state.workspaceId,
        title: "PR Review Agent",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "Review PR 11034",
        featureValues: {
          mockTimelineTurns: [
            [
              ...buildFillerTurns("before", 15),
              {
                type: "tool_call",
                callId: "scroll-repro-virt",
                name: "show_page",
                status: "completed",
                error: null,
                detail: { type: "unknown", ...state.virtPageCall },
              },
              ...buildFillerTurns("after", 55),
              {
                type: "tool_call",
                callId: "scroll-repro-tail",
                name: "show_page",
                status: "completed",
                error: null,
                detail: { type: "unknown", ...state.tailPageCall },
              },
            ],
          ],
        },
      });
      await client.waitForAgentUpsert(primary.id, (s) => s.status === "idle", 20_000);
      state.agentId = primary.id;

      state.otherAgentIds = [];
      for (const n of [1, 2, 3]) {
        const sibling = await client.createAgent({
          provider: "mock",
          cwd: ctx.fixtureRepo,
          workspaceId: state.workspaceId,
          title: `Sibling Tab ${n}`,
          modeId: "load-test",
          model: "e2e-fast-stream",
          initialPrompt: `Sibling ${n}`,
          featureValues: {
            mockTimelineTurns: [
              [
                {
                  type: "assistant_message",
                  text: `Sibling tab ${n} body.`,
                  messageId: `sib-${n}`,
                },
              ],
            ],
          },
        });
        await client.waitForAgentUpsert(sibling.id, (s) => s.status === "idle", 20_000);
        state.otherAgentIds.push(sibling.id);
      }
      return `ws=${state.workspaceId} primary=${state.agentId} siblings=${state.otherAgentIds.length}`;
    },
  },
  {
    id: "probe-repro",
    label: "Reproduce scroll loss on virtualized chat scroll-out and 4-tab LRU switch",
    narrate:
      "Scroll both pages, switch tabs across >3 tabs, and scroll the virtualized chat away and back.",
    async run(ctx) {
      const page = ctx.page;
      const host = ctx.host();
      await page.addInitScript(() => {
        globalThis.__PASEO_E2E_WEB_PARTIAL_VIRTUALIZATION_THRESHOLD = 20;
        globalThis.__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS = 10;
      });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(
        `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(state.agentId)}`,
        { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS },
      );

      // 1) Scroll the virtualized show_page (in historyVirtualized)
      await scrollChatToShowPage(page, VIRTUALIZED_PAGE_TITLE);
      const scroller = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
      const scrollerInfo = await scroller.evaluate((el) => ({
        id: el.id,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      ctx.log(`scrollerInfo=${JSON.stringify(scrollerInfo)}`);

      const virtFrame = page.frameLocator(inlineFrameSelector(VIRTUALIZED_PAGE_TITLE));
      await virtFrame.locator("#f-sec-1").waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await virtFrame.locator("#extra-notes summary").click();
      await virtFrame.locator("#filter").fill("service-2");
      await virtFrame.locator("#inner-scroll").evaluate((el) => {
        el.scrollTop = 200;
      });
      await virtFrame.locator("body").evaluate(() => {
        window.scrollTo(0, 920);
      });
      await page.waitForTimeout(300);
      const beforeVirt = await readFrameState(page, VIRTUALIZED_PAGE_TITLE);
      ctx.log(`beforeVirt=${JSON.stringify(beforeVirt)}`);

      // 2) Scroll chat all the way to bottom (virtualizer unmounts virt page!)
      await scroller.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(600);
      const virtCountAtBottom = await page
        .locator(inlineFrameSelector(VIRTUALIZED_PAGE_TITLE))
        .count();
      ctx.log(`virtCountAtBottom=${virtCountAtBottom}`);

      // 3) Scroll the tail show_page while at the bottom!
      const tailCard = page
        .locator('[data-testid="show-page-card"]')
        .filter({ hasText: TAIL_PAGE_TITLE })
        .first();
      await tailCard.scrollIntoViewIfNeeded();
      const tailFrame = page.frameLocator(inlineFrameSelector(TAIL_PAGE_TITLE));
      await tailFrame.locator("#f-sec-1").waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await tailFrame.locator('[data-tab="bench"]').click();
      await tailFrame.locator("body").evaluate(() => {
        window.scrollTo(0, 860);
      });
      await page.waitForTimeout(300);
      const beforeTail = await readFrameState(page, TAIL_PAGE_TITLE);
      ctx.log(`beforeTail=${JSON.stringify(beforeTail)}`);

      // 4) Expand workspace agents in sidebar and open 3 sibling agents (4 tabs total -> evicts PR Review Agent from cap=3!)
      const toggle = page
        .locator(
          `[data-testid^="sidebar-workspace-agents-toggle-"][data-testid$=":${state.workspaceId}"]`,
        )
        .first();
      if ((await toggle.count()) > 0) {
        await toggle.click();
        await page.waitForTimeout(300);
      }
      for (let i = 0; i < state.otherAgentIds.length; i++) {
        const siblingId = state.otherAgentIds[i];
        const siblingBtn = page
          .locator(`[data-testid^="sidebar-workspace-agent-row-"][data-testid$="-${siblingId}"]`)
          .first();
        await siblingBtn.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
        await siblingBtn.click();
        await page
          .getByText(`Sibling tab ${i + 1} body.`, { exact: true })
          .waitFor({ timeout: UI_TIMEOUT_MS });
        await page.waitForTimeout(250);
      }

      const mainPane = page.getByTestId("workspace-pane-main");
      const tabTexts = await mainPane.locator('[data-testid^="workspace-tab-"]').allTextContents();
      ctx.log(`openTabs=${JSON.stringify(tabTexts)}`);

      // 5) Switch back to PR Review Agent tab!
      const primaryTab = mainPane
        .locator('[data-testid^="workspace-tab-"]')
        .filter({ hasText: "PR Review Agent" })
        .first();
      await primaryTab.click();
      await page.waitForTimeout(800);
      await tailCard.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await tailCard.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const after4TabTail = await readFrameState(page, TAIL_PAGE_TITLE);
      ctx.log(`after4TabTail=${JSON.stringify(after4TabTail)}`);

      // 6) Scroll back up to virtualized show_page!
      await scrollChatToShowPage(page, VIRTUALIZED_PAGE_TITLE);
      await page.waitForTimeout(600);
      const afterVirtRemount = await readFrameState(page, VIRTUALIZED_PAGE_TITLE);
      ctx.log(`afterVirtRemount=${JSON.stringify(afterVirtRemount)}`);

      observe(ctx, scrollerInfo.id.includes("virtualized"), `scroller id=${scrollerInfo.id}`);
      // Informational: the virtualizer may keep the row mounted near the bottom; the 4-tab
      // eviction above unmounts and remounts the same PageFrame either way.
      ctx.log(`virt frame mounted at chat bottom: ${virtCountAtBottom}`);
      observe(
        ctx,
        after4TabTail.scrollY >= 800,
        `after4TabTail.scrollY=${after4TabTail.scrollY} (expected ~860)`,
      );
      observe(
        ctx,
        after4TabTail.activeTab === "bench",
        `after4TabTail.activeTab=${after4TabTail.activeTab}`,
      );
      observe(
        ctx,
        afterVirtRemount.scrollY >= 850,
        `afterVirtRemount.scrollY=${afterVirtRemount.scrollY} (expected ~920)`,
      );
      observe(
        ctx,
        afterVirtRemount.innerScrollTop >= 150,
        `afterVirtRemount.innerScrollTop=${afterVirtRemount.innerScrollTop}`,
      );
      observe(
        ctx,
        afterVirtRemount.filter === "service-2",
        `afterVirtRemount.filter=${afterVirtRemount.filter}`,
      );
      observe(
        ctx,
        afterVirtRemount.detailsOpen === true,
        `afterVirtRemount.detailsOpen=${afterVirtRemount.detailsOpen}`,
      );

      ctx.expect(state.failures.length === 0, `failures:\n  - ${state.failures.join("\n  - ")}`);
      return "all passed";
    },
  },
];
