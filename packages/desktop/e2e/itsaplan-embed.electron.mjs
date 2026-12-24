import { createServer } from "node:http";
import path from "node:path";
import { expect } from "@playwright/test";

const SETTINGS_KEY = "@paseo:app-settings";
const GUEST = '[data-paseo-browser-id="itsaplan-embed"]';

// Transparent like itsaplan in Paseo's glass theme, where whatever the screen draws behind the
// guest shows through it.
const BOARD = `<!doctype html><title>Board</title>
  <style>body { margin: 0; font: 14px sans-serif; color: #ddd }
    main { display: flex; gap: 12px; padding: 12px }
    section { flex: 1; height: 420px; padding: 12px; border: 1px solid #666; border-radius: 8px }</style>
  <main><section>Backlog 0</section><section>Todo 0</section><section>In Progress 0</section></main>`;

/** A stand-in itsaplan on a fixed port. `state.slowImage` keeps the page from finishing its load. */
function createItsaplan() {
  const state = { status: 200, slowImage: false, pageLoads: 0 };
  let server = null;
  let port = 0;
  const start = async () => {
    server = createServer((request, response) => {
      if (request.url === "/slow.png") return;
      if (request.url === "/favicon.ico") return void response.writeHead(204).end();
      state.pageLoads += 1;
      response.writeHead(state.status, { "content-type": "text/html; charset=utf-8" });
      if (state.status !== 200) return void response.end();
      response.end(BOARD + (state.slowImage ? '<img src="/slow.png" alt="">' : ""));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    port = server.address().port;
  };
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { state, start, stop, origin: () => `http://127.0.0.1:${port}` };
}

/**
 * The itsaplan pane shows its page, a spinner while there is no page yet, or an error whose Retry
 * can be clicked. The page lives in a persistent guest that loads while no pane is open.
 */
export async function runItsaplanEmbedRegression({ page, evaluateMain, artifactDir }) {
  const itsaplan = createItsaplan();
  await itsaplan.start();
  const originalSettings = await page.evaluate((key) => localStorage.getItem(key), SETTINGS_KEY);
  const reloadWith = async (settings) => {
    await page.evaluate(
      ([key, value]) =>
        value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value),
      [SETTINGS_KEY, settings],
    );
    await page.reload();
    await expect(page.getByTestId("sidebar-itsaplan")).toBeVisible({ timeout: 90_000 });
  };

  // The stack keeps covered screens mounted, so more than one pane can exist; one is visible.
  const pane = page.getByTestId("itsaplan-embed").filter({ visible: true });
  // The screen draws its spinner and its error in an overlay next to the embed.
  const overlay = page.locator('[data-testid="itsaplan-embed"] + *').filter({ visible: true });
  const retry = page.getByTestId("itsaplan-retry").filter({ visible: true });
  const open = async () => {
    await page.getByTestId("sidebar-itsaplan").click();
    await expect(pane).toHaveCount(1);
  };
  const leave = async () => {
    await page.getByTestId("sidebar-sessions").click();
    await expect(pane).toHaveCount(0);
  };
  const guestDomReady = () =>
    expect(page.locator(`${GUEST}[data-paseo-dom-ready="true"]`)).toBeAttached({ timeout: 30_000 });
  const reloadGuest = () =>
    page.evaluate((selector) => document.querySelector(selector).reload(), GUEST);
  const guestCovers = () =>
    pane.evaluate((target, selector) => {
      const { left, top, width, height } = target.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2)?.matches(selector);
    }, GUEST);

  const failures = [];
  const results = {};
  // Every case runs and leaves a screenshot, so one run shows the whole state of the pane.
  const check = async (name, assertion) => {
    // The spinner clears within a frame of the load; this wait also catches one that comes back.
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: path.join(artifactDir, `itsaplan-${name}.png`) });
    try {
      await assertion();
      results[name] = "passed";
    } catch (error) {
      results[name] = "failed";
      failures.push(`${name}: ${String(error.message).split("\n")[0]}`);
    }
  };
  const showsBoard = async () => {
    await expect(overlay).toHaveCount(0, { timeout: 5_000 });
    expect(await guestCovers(), "the page is not on screen").toBe(true);
  };
  const showsRetry = async () => {
    await expect(retry).toBeVisible({ timeout: 5_000 });
    // A trial click fails when the guest is painted over the button.
    await retry.click({ trial: true, timeout: 2_000 });
  };

  try {
    const settings = { ...JSON.parse(originalSettings ?? "{}"), itsaplanOrigin: itsaplan.origin() };
    await reloadWith(JSON.stringify(settings));
    await expect.poll(() => itsaplan.state.pageLoads, { timeout: 30_000 }).toBeGreaterThan(0);
    await guestDomReady();

    await open();
    await check("first-open", showsBoard);

    await leave();
    await open();
    await check("back-from-another-screen", showsBoard);
    await page.goBack();
    await page.goBack();
    await check("history-back", showsBoard);

    await evaluateMain("win.setContentSize(1180, 760); return true;");
    await reloadGuest();
    await check("page-reloads-itself", showsBoard);

    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await check("network-back", showsBoard);

    const guestId = await page.evaluate(
      (selector) => document.querySelector(selector).getWebContentsId(),
      GUEST,
    );
    await evaluateMain(
      `process.mainModule.require('electron').webContents.fromId(${guestId}).forcefullyCrashRenderer(); return true;`,
    );
    await check("page-process-died", showsRetry);
    await retry.click({ timeout: 2_000 }).catch(() => reloadGuest());
    await check("retry-after-crash", showsBoard);

    itsaplan.state.status = 502;
    await reloadGuest();
    await check("proxy-answers-502", showsRetry);
    itsaplan.state.status = 200;

    await itsaplan.stop();
    await reloadGuest();
    await check("unreachable", showsRetry);
    await itsaplan.start();
    // Either the click or the guest's own retry brings the page back.
    await retry.click({ timeout: 2_000 }).catch(() => undefined);
    await check("reachable-again", showsBoard);

    await leave();
    itsaplan.state.slowImage = true;
    await reloadWith(JSON.stringify(settings));
    await guestDomReady();
    await open();
    await check("slow-image", showsBoard);

    expect(failures, "itsaplan pane").toEqual([]);
    return results;
  } finally {
    itsaplan.state.slowImage = false;
    await itsaplan.stop().catch(() => undefined);
    await reloadWith(originalSettings);
  }
}
