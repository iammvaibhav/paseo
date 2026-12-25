import { createServer } from "node:http";
import path from "node:path";
import { expect } from "@playwright/test";

const REGISTRY_KEY = "@paseo:daemon-registry";
const FRAME_MS = 1_500;

/** A stand-in VS Code page. `/frame` answers slowly, like a preview's inner page over a VPN. */
async function startVsCode() {
  const server = createServer((request, response) => {
    if (request.url.startsWith("/frame")) {
      setTimeout(() => response.end("<p>preview</p>"), FRAME_MS);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>code</title><p>VS Code</p>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { origin: `http://127.0.0.1:${server.address().port}`, close };
}

/**
 * VS Code builds an inner page for every Markdown preview. Electron reports that as loading of the
 * whole guest; the VS Code tab must not show it, or VS Code looks as if it reloads.
 */
export async function runVsCodePreviewLoadingRegression({
  page,
  serverId,
  workspaceId,
  artifactDir,
}) {
  const vscode = await startVsCode();
  const registry = await page.evaluate((key) => localStorage.getItem(key), REGISTRY_KEY);
  try {
    const hosts = JSON.parse(registry);
    for (const host of hosts) host.browserEditorUrl = vscode.origin;
    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, value),
      [REGISTRY_KEY, JSON.stringify(hosts)],
    );
    await page.reload();
    const row = page.getByTestId(`sidebar-workspace-row-${serverId}:${workspaceId}`);
    await expect(row).toBeVisible({ timeout: 90_000 });
    await row.click();
    // The menu picks the editor, and the main button opens it.
    await page.getByTestId("workspace-open-in-editor-caret").filter({ visible: true }).click();
    await page.getByTestId("workspace-open-in-editor-item-vscode-web").click();
    await page.getByTestId("workspace-open-in-editor-primary").filter({ visible: true }).click();
    const tab = page
      .locator('[data-testid^="workspace-tab-browser_"]')
      .filter({ visible: true })
      .first();
    await expect(tab).toBeVisible({ timeout: 30_000 });
    const guest = `webview[src^="${vscode.origin}"]`;
    await expect(page.locator(`${guest}[data-paseo-dom-ready="true"]`)).toBeAttached({
      timeout: 30_000,
    });
    // The page's own load shows, and ends.
    await page.waitForTimeout(3_000);

    await tab.evaluate((element) => {
      window.vscodeTabChanges = 0;
      new MutationObserver((changes) => (window.vscodeTabChanges += changes.length)).observe(
        element,
        { subtree: true, childList: true, attributes: true },
      );
    });
    const loads = await page.evaluate(async (selector) => {
      const webview = document.querySelector(selector);
      let started = 0;
      webview.addEventListener("did-start-loading", () => (started += 1));
      await webview.executeJavaScript(`new Promise((resolve) => {
        const frame = document.createElement("iframe");
        frame.onload = () => resolve(true);
        frame.src = "/frame";
        document.body.append(frame);
      })`);
      return started;
    }, guest);
    await page.screenshot({ path: path.join(artifactDir, "vscode-preview-loading.png") });
    expect(loads, "Electron reports the inner page as loading").toBeGreaterThan(0);
    expect(await page.evaluate(() => window.vscodeTabChanges)).toBe(0);
    return "passed";
  } catch (error) {
    await page.screenshot({ path: path.join(artifactDir, "vscode-preview-loading-failure.png") });
    throw error;
  } finally {
    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, value),
      [REGISTRY_KEY, registry],
    );
    await vscode.close();
  }
}
