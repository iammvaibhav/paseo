import { expect, test } from "../support/fixtures";
import type { Page } from "@playwright/test";
import { openAddProjectFlow, addProjectFlow } from "../support/helpers/add-project-flow";
import {
  openCompactSidebar,
  expectCompactSidebarOpen,
} from "../support/helpers/usage-sidebar-item";
import { gotoAppShell } from "../support/helpers/app";
import {
  LEGACY_PLUGIN_ID,
  SHOWCASE_PLUGIN_ID,
  approveSidebarPluginsInUi,
  installSidebarPlugins,
} from "../support/helpers/plugin-sidebar-items";
import {
  expectFooterIconRow,
  expectFooterSeparator,
  hoverFooterAddProject,
  footerScreenshot,
  expectFooterItemHidden,
  expectFooterOrder,
  expectFooterSettingsKeys,
  expectSidebarItemHidden,
  expectSidebarNavSettingsOrder,
  expectSidebarNavSettingsRow,
  expectSidebarOrder,
  leaveSettings,
  moveFooterItemUp,
  moveSidebarNavItemUp,
  openSidebarNavSettings,
  seedSidebarFooterPreferences,
  seedSidebarNavPreferences,
  setFooterItemVisible,
  setSidebarNavItemVisible,
} from "../support/helpers/sidebar-nav-settings";

async function showDeveloperToast(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.getElementById("error-toast")?.remove();
    const toast = document.createElement("div");
    toast.id = "error-toast";
    toast.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:white";
    // Expo renders its unnamed dismiss button in an open shadow root.
    const button = document.createElement("button");
    button.style.cssText = "width:24px;height:24px";
    button.addEventListener("click", () => toast.remove());
    toast.attachShadow({ mode: "open" }).appendChild(button);
    document.body.appendChild(toast);
  });
}

test("developer toasts leave concurrent sidebar layout checks uninterrupted", async ({ page }) => {
  await gotoAppShell(page);
  await showDeveloperToast(page);
  await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
  await expect(page.locator('[data-testid="sidebar-global-new-workspace"]:visible')).toBeVisible();
  await expectFooterIconRow(page);
  await expect(page.locator("#error-toast")).toBeHidden();
});

test.describe("Sidebar items in Appearance settings", () => {
  test("places Search and New workspace in the top bar and History and itsaplan above the workspaces", async ({
    page,
  }) => {
    await gotoAppShell(page);

    await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-global-new-workspace"]:visible'),
    ).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-sessions"]:visible')).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-itsaplan"]:visible')).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-nav-drag-strip"]:visible')).toHaveCount(0);

    // Without plugin items neither the Header nor the Footer card has anything to arrange.
    await openSidebarNavSettings(page);
    await expect(page.getByTestId("sidebar-nav-section-header")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-nav-section-footer")).toHaveCount(0);
  });

  test("ignores retired built-in header keys", async ({ page }) => {
    await seedSidebarNavPreferences(page, [
      { key: "new-workspace", visible: false },
      { key: "history", visible: false },
      { key: "search", visible: false },
      { key: "schedules", visible: false },
    ]);
    await gotoAppShell(page);

    await expect(page.locator('[data-testid="sidebar-settings"]:visible')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-global-new-workspace"]:visible'),
    ).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-sessions"]:visible')).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-nav-drag-strip"]:visible')).toHaveCount(0);
  });
});

test.describe("Sidebar plugin header items in Appearance settings", () => {
  const deploysKey = `plugin:${SHOWCASE_PLUGIN_ID}:deploys`;
  const entryKey = `plugin:${LEGACY_PLUGIN_ID}:entry`;
  const hiddenKey = `plugin:${LEGACY_PLUGIN_ID}:hidden`;
  let cleanup: () => Promise<void>;

  test.beforeEach(async () => {
    ({ cleanup } = await installSidebarPlugins());
  });

  test.afterEach(async () => {
    await cleanup();
  });

  test("owner reorders and hides plugin header rows", async ({ page }) => {
    test.setTimeout(120_000);
    await gotoAppShell(page);
    await approveSidebarPluginsInUi(page);

    await test.step("the Header card lists plugin items", async () => {
      await openSidebarNavSettings(page);
      await expect(page.getByTestId("sidebar-nav-section-header-info")).toHaveAccessibleName(
        "About Header",
      );
      await expectSidebarNavSettingsRow(page, {
        key: deploysKey,
        label: "Deploys",
        visible: true,
      });
      await expectSidebarNavSettingsRow(page, {
        key: entryKey,
        label: "Legacy entry",
        visible: true,
      });
      await expectSidebarNavSettingsRow(page, {
        key: hiddenKey,
        label: "Legacy hidden",
        visible: true,
      });
    });

    await test.step("moving Legacy hidden above Legacy entry updates the sidebar", async () => {
      await expectSidebarNavSettingsOrder(page, [entryKey, hiddenKey]);
      await moveSidebarNavItemUp(page, hiddenKey);
      await expectSidebarNavSettingsOrder(page, [hiddenKey, entryKey]);
      await leaveSettings(page);
      await expectSidebarOrder(page, [hiddenKey, entryKey]);
      await expect(page.locator('[data-testid="sidebar-nav-separator"]:visible')).toHaveCount(1);
    });

    await test.step("turning Legacy entry off hides it and keeps across a reload", async () => {
      await openSidebarNavSettings(page);
      await setSidebarNavItemVisible(page, entryKey, false, "Legacy entry");
      await leaveSettings(page);
      await expectSidebarItemHidden(page, entryKey);
      await page.reload();
      await expect(page.locator('[data-testid="sidebar-settings"]:visible')).toBeVisible({
        timeout: 30_000,
      });
      await expectSidebarItemHidden(page, entryKey);
    });
  });
});

test.describe("Sidebar footer rows in Appearance settings", () => {
  const syncKey = `plugin:${SHOWCASE_PLUGIN_ID}:sync`;
  const brokenKey = `plugin:${SHOWCASE_PLUGIN_ID}:broken`;
  let cleanup: () => Promise<void>;

  test.beforeEach(async () => {
    ({ cleanup } = await installSidebarPlugins());
  });

  test.afterEach(async () => {
    await cleanup();
  });

  function syncRow(page: Page) {
    return page.locator(`[data-testid="plugin-sidebar-footer-${SHOWCASE_PLUGIN_ID}-sync"]:visible`);
  }

  test("fixed footer line keeps its five icons, Help and Settings at the end", async ({ page }) => {
    test.setTimeout(120_000);
    await seedSidebarFooterPreferences(page, [{ key: "add-project", visible: false }]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoAppShell(page);
    await approveSidebarPluginsInUi(page);
    await expect(syncRow(page)).toBeVisible({ timeout: 30_000 });
    await expectFooterIconRow(page);
    await expectFooterSeparator(page, true);
    await footerScreenshot(page, "footer-desktop-with-rows");
    await hoverFooterAddProject(page);
    await footerScreenshot(page, "footer-desktop-add-project-tooltip");
    await openAddProjectFlow(page);
    await page.keyboard.press("Escape");
    await expect(addProjectFlow(page)).toBeHidden();
    await openSidebarNavSettings(page);
    await expectFooterSettingsKeys(page, [syncKey, brokenKey]);
    await setFooterItemVisible(page, syncKey, false);
    await setFooterItemVisible(page, brokenKey, false);
    await leaveSettings(page);
    await expectFooterSeparator(page, false);
    await expectFooterIconRow(page);
    await footerScreenshot(page, "footer-desktop-without-rows");
    await page.setViewportSize({ width: 390, height: 844 });
    await openCompactSidebar(page);
    await expectFooterSeparator(page, false);
    await expectFooterIconRow(page);
    await footerScreenshot(page, "footer-compact-without-rows");
    await page.locator('[data-testid="sidebar-add-project"]:visible').hover();
    await expect(page.getByTestId("sidebar-add-project-tooltip")).toHaveCount(0);
    await footerScreenshot(page, "footer-compact-add-project-hover");
    await openAddProjectFlow(page);
    await page.keyboard.press("Escape");
    await expect(addProjectFlow(page)).toBeHidden();
    await expectCompactSidebarOpen(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSidebarNavSettings(page);
    await setFooterItemVisible(page, syncKey, true);
    await leaveSettings(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await openCompactSidebar(page);
    await expectCompactSidebarOpen(page);
    await expectFooterSeparator(page, true);
    await expectFooterIconRow(page);
    await footerScreenshot(page, "footer-compact-with-rows");
  });

  test("owner reorders and hides footer rows; the icon row stays fixed", async ({ page }) => {
    test.setTimeout(120_000);
    // Keys for the fixed footer icon buttons are ignored.
    await seedSidebarFooterPreferences(page, [
      { key: "help", visible: false },
      { key: "hosts", visible: false },
      { key: "import", visible: false },
    ]);
    await gotoAppShell(page);
    await approveSidebarPluginsInUi(page);
    await expect(syncRow(page)).toBeVisible({ timeout: 30_000 });

    await test.step("the Footer card lists only the footer rows", async () => {
      await openSidebarNavSettings(page);
      await expect(page.getByTestId("sidebar-nav-section-footer-info")).toHaveAccessibleName(
        "About Footer",
      );
      await expectFooterSettingsKeys(page, [syncKey, brokenKey]);
      await leaveSettings(page);
      await expectFooterOrder(page, [syncKey]);
      await expectFooterIconRow(page);
      await expectFooterSeparator(page, true);
    });

    await test.step("moving Broken up and hiding Sync changes the rows", async () => {
      await openSidebarNavSettings(page);
      await moveFooterItemUp(page, brokenKey);
      await setFooterItemVisible(page, syncKey, false);
      await expectFooterSettingsKeys(page, [brokenKey, syncKey]);
      await leaveSettings(page);
      await expectFooterItemHidden(page, syncKey);
      await expectFooterIconRow(page);
    });

    await test.step("the rows keep that shape across a reload", async () => {
      await page.reload();
      await expect(page.locator('[data-testid="sidebar-settings"]:visible')).toBeVisible({
        timeout: 30_000,
      });
      await expectFooterItemHidden(page, syncKey);
      await expectFooterIconRow(page);
      await openSidebarNavSettings(page);
      await expectFooterSettingsKeys(page, [brokenKey, syncKey]);
    });
  });
});
