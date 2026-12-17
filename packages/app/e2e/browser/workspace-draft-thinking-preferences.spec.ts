import { expect, test, type Page } from "../support/fixtures";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForDraftComposer } from "../support/helpers/command-center-agent-controls";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";

const DISABLE_DEFAULT_SEED_ONCE_KEY = "@paseo:e2e-disable-default-seed-once";
const SEED_NONCE_KEY = "@paseo:e2e-seed-nonce";

async function openNewAgentTab(page: Page): Promise<void> {
  // Preference persistence does not depend on the animated tab-creation menu.
  await runWorkspaceActionFromCommandCenter(page, "New agent");
  await waitForDraftComposer(page);
}

async function expectThinkingSelected(page: Page, label: string): Promise<void> {
  await expect(
    page
      .getByRole("button", { name: `Select thinking option (${label})` })
      .filter({ visible: true }),
  ).toBeVisible({ timeout: 30_000 });
}

async function reloadWithPersistedPreferences(page: Page): Promise<void> {
  await page.evaluate(
    ({ disableKey, nonceKey }) => {
      const nonce = localStorage.getItem(nonceKey);
      if (!nonce) throw new Error("Expected the Playwright seed nonce before reload");
      localStorage.setItem(disableKey, nonce);
    },
    { disableKey: DISABLE_DEFAULT_SEED_ONCE_KEY, nonceKey: SEED_NONCE_KEY },
  );
  await page.reload();
  await waitForDraftComposer(page);
}

async function seedLegacyModelPreference(page: Page): Promise<void> {
  await page.evaluate(() => {
    const storageKey = "@paseo:create-agent-preferences";
    const raw = localStorage.getItem(storageKey);
    const preferences = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        ...preferences,
        provider: "mock",
        providerPreferences: {
          ...(preferences.providerPreferences as Record<string, unknown> | undefined),
          mock: {
            model: "legacy-five-minute-stream",
            thinkingByModel: { "legacy-five-minute-stream": "medium" },
          },
        },
      }),
    );
  });
}

test.describe("Workspace draft thinking preferences", () => {
  test.describe.configure({ timeout: 180_000 });

  test("canonicalizes a retired model preference and restores its thinking option", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "draft-model-alias-preferences-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openNewAgentTab(page);
      await seedLegacyModelPreference(page);
      await reloadWithPersistedPreferences(page);

      await expect(
        page.getByRole("button", { name: "Select model (Five minute stream)" }),
      ).toBeVisible({ timeout: 30_000 });
      await expectThinkingSelected(page, "Medium");
    } finally {
      await workspace.cleanup();
    }
  });
});
