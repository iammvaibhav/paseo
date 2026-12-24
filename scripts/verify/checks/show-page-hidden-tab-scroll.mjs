import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { declineArtifactsPlugin } from "../lib/artifacts-plugin.mjs";
// Plain Chromium keeps an iframe's scroll under display: none, Electron's does not, so this
// only fails where the bug lives: run it against Electron with ELECTRON_CDP set (see
// scripts/verify/electron-cdp-launch.cjs and docs/visual-replies.md).
export const meta = {
  name: "show-page-hidden-tab-scroll",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "A reader inside a tall show_page finds the same place, and the page's own sideways scroll, in the same iframe, after opening a new tab and coming back (the chat is hidden with display: none). ELECTRON_CDP attaches to Electron instead of the harness Chromium.",
};
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PAGE = `<div style="width:3000px;height:3000px;background:linear-gradient(red,blue)"><h1>tall</h1></div><script>document.title='x'</script>`;
export const steps = [
  {
    id: "hide-and-return",
    label: "Scroll the page, open a new agent tab, return",
    narrate: "The reader keeps the place in the page after another tab is opened over it.",
    async run(ctx) {
      const dist = path.join(repoRoot, "packages/server/dist/server/server/page-tools");
      const { registerPageTools } = await import(path.join(dist, "tools.js"));
      const { PageStore } = await import(path.join(dist, "page-store.js"));
      const dir = path.join(ctx.artifactsDir, "probe");
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, "p.html"), PAGE);
      const handlers = new Map();
      registerPageTools({
        registerTool: (n, _c, h) => handlers.set(n, h),
        previewBrowser: { capture: async () => ({ kind: "failed", message: "x" }) },
        pageStore: new PageStore(ctx.host().home),
        resolveCallerCwd: () => dir,
      });
      const r = await handlers.get("show_page")({ title: "Probe page", path: "p.html" });
      const call = {
        input: { title: "Probe page", path: "p.html" },
        output: { content: r.content },
      };
      const client = ctx.host().client;
      const ws = (
        await client.createWorkspace({
          source: { kind: "directory", path: ctx.fixtureRepo },
          title: "probe",
        })
      ).workspace.id;
      const agent = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId: ws,
        title: "Probe agent",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "go",
        featureValues: {
          mockTimelineTurns: [
            [
              { type: "assistant_message", text: "hi", messageId: "m1" },
              {
                type: "tool_call",
                callId: "sp1",
                name: "show_page",
                status: "completed",
                error: null,
                detail: { type: "unknown", ...call },
              },
              { type: "assistant_message", text: "done", messageId: "m2" },
            ],
          ],
        },
      });
      await client.waitForAgentUpsert(agent.id, (s) => s.status === "idle", 20000);
      let page = ctx.page;
      let browser = null;
      if (process.env.ELECTRON_CDP) {
        const { chromium } = await import("playwright");
        browser = await chromium.connectOverCDP(process.env.ELECTRON_CDP);
        page = browser.contexts()[0].pages()[0];
        const h = ctx.host();
        const endpoint = h.httpUrl.replace(/^https?:\/\//, "");
        const now = new Date().toISOString();
        const profile = [
          {
            serverId: h.serverId,
            label: "probe",
            connections: [
              { id: `direct:${endpoint}`, type: "directTcp", endpoint, password: ctx.password },
            ],
            preferredConnectionId: `direct:${endpoint}`,
            createdAt: now,
            updatedAt: now,
          },
        ];
        await declineArtifactsPlugin(page, [h.serverId]);
        await page.addInitScript((hosts) => {
          localStorage.setItem("@paseo:e2e", "1");
          localStorage.setItem("@paseo:daemon-registry", JSON.stringify(hosts));
        }, profile);
      }
      if (process.env.DESKTOP === "1")
        await page.addInitScript(() => {
          window.paseoDesktop = undefined;
        });
      await page.setViewportSize({ width: 1280, height: 900 });
      const host = ctx.host();
      await page.goto(
        `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(ws)}?open=agent:${encodeURIComponent(agent.id)}`,
        { waitUntil: "domcontentloaded" },
      );
      const frameSel = 'iframe[data-testid="show-page-frame"]';
      await page.locator(frameSel).waitFor({ state: "attached", timeout: 30000 });
      const fl = page.frameLocator(frameSel);
      await fl.locator("h1").waitFor({ timeout: 30000 });
      await page.waitForTimeout(1500);
      const read = () =>
        fl.locator("body").evaluate(() => ({ t: performance.timeOrigin, x: Math.round(scrollX) }));
      // Where the page sits in the window: the reader's place in it is the chat's scroll.
      const readTop = async () => Math.round((await page.locator(frameSel).boundingBox()).y);
      const iframeEl = await page.locator(frameSel).elementHandle();
      await iframeEl.evaluate((e) => {
        window.__marker = e;
      });
      await fl.locator("body").evaluate(() => scrollTo(700, 0));
      // Scroll as a reader: the wheel over the page moves the chat up from its newest message.
      const box = await page.getByTestId("agent-chat-scroll").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -900);
      await page.waitForTimeout(800);
      const before = { ...(await read()), top: await readTop() };
      await page.getByTestId("workspace-pane-main").getByTestId("workspace-new-tab-button").click();
      await page.waitForTimeout(800);
      const items = await page
        .locator('[data-testid^="workspace-new-tab-menu-"]')
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
      ctx.log("menu " + JSON.stringify(items));
      await page.getByTestId("workspace-new-tab-menu-agent").click();
      await page.waitForTimeout(1500);
      const chain = await page
        .locator(frameSel)
        .evaluate((el) => {
          const out = [];
          for (let n = el; n && n !== document.body; n = n.parentElement) {
            const cs = getComputedStyle(n);
            if (
              cs.display === "none" ||
              cs.visibility === "hidden" ||
              cs.contentVisibility === "hidden"
            )
              out.push(
                n.tagName + ":" + cs.display + "/" + cs.visibility + "/" + cs.contentVisibility,
              );
          }
          return { hiddenAncestors: out, rects: el.getClientRects().length };
        })
        .catch((e) => String(e));
      const hiddenX = await fl
        .locator("body")
        .evaluate(() => Math.round(scrollX))
        .catch((e) => String(e).slice(0, 60));
      ctx.log("hidden " + JSON.stringify({ chain, hiddenX }));
      const sameNode = await page.evaluate(() => !!window.__marker && window.__marker.isConnected);
      await page.screenshot({ path: path.join(dir, "newtab.png") });
      await page.getByText("Probe agent", { exact: true }).first().click({ force: true });
      await page.waitForTimeout(2500);
      const after = { ...(await read()), top: await readTop() };
      const nodes = await page.locator(frameSel).count();
      await page.waitForTimeout(1500);
      const ua = await page.evaluate(() => navigator.userAgent);
      if (browser) await browser.close();
      ctx.expect(
        before.x === 700 && after.x === before.x && after.top === before.top && sameNode,
        `sideways ${before.x} -> ${after.x}, page top ${before.top} -> ${after.top}, iframe kept: ${sameNode}`,
      );
      return JSON.stringify({
        ua: ua.match(/(Electron|Chrome)\/[\d.]+/g),
        before,
        after,
        markerConnected: sameNode,
        nodes,
      });
    },
  },
];
