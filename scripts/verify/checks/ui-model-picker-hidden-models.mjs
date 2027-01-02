export const meta = {
  name: "ui-model-picker-hidden-models",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Models unchecked in a provider's settings (the host's daemon.visibleModels allow-list) stay " +
    "out of the composer's model picker: the desktop two-pane picker and the phone Agent settings " +
    "Model page list only the checked models.",
};

const UI_TIMEOUT_MS = 30_000;
const ROW_PREFIX = "model-row-mock-";
/** The checked mock models; every other mock model is unchecked. The agent runs the first one. */
const VISIBLE_MODELS = ["one-minute-stream", "ten-second-stream"];
const EXPECTED = [...VISIBLE_MODELS].sort().join(", ");

function agentUrl(ctx) {
  const host = ctx.host();
  return `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(ctx.workspaceId)}?open=agent:${encodeURIComponent(ctx.agentId)}`;
}

/** Mock model ids the open picker shows, sorted. */
async function listedMockModels(page) {
  const testIds = await page.$$eval(`[data-testid^="${ROW_PREFIX}"]`, (nodes) =>
    nodes
      .filter((node) => node.getClientRects().length > 0)
      .map((node) => node.getAttribute("data-testid")),
  );
  return [...new Set(testIds.map((id) => id.slice(ROW_PREFIX.length)))].sort();
}

/** Waits for the mock rows, opening the mock provider's section or pane first when it is closed. */
async function showMockRows(page) {
  const firstRow = page
    .locator(`[data-testid="${ROW_PREFIX}${VISIBLE_MODELS[0]}"]:visible`)
    .first();
  if (await firstRow.isVisible().catch(() => false)) return;
  const provider = page.locator('[data-testid="model-provider-mock"]:visible').first();
  if (await provider.isVisible().catch(() => false)) await provider.click();
  await firstRow.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
}

export const steps = [
  {
    id: "seed",
    label: "Create an idle mock agent and uncheck every mock model but two",
    narrate: "The host keeps two mock models checked and hides the rest.",
    async run(ctx) {
      const client = ctx.host().client;
      const workspace = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: "model-picker-hidden-models",
      });
      const workspaceId = workspace.workspace?.id;
      ctx.expect(Boolean(workspaceId), "workspace created");
      const agent = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId,
        title: "Model picker hidden models",
        modeId: "load-test",
        model: VISIBLE_MODELS[0],
      });
      await client.patchDaemonConfig({
        visibleModels: VISIBLE_MODELS.map((model) => `mock:${model}`),
      });
      const { config } = await client.getDaemonConfig();
      ctx.expect(
        JSON.stringify(config.visibleModels) ===
          JSON.stringify(VISIBLE_MODELS.map((model) => `mock:${model}`)),
        `host allow-list stored (got ${JSON.stringify(config.visibleModels)})`,
      );
      ctx.workspaceId = workspaceId;
      ctx.agentId = agent.id;
      return `agent ${agent.id}; visibleModels ${config.visibleModels.join(", ")}`;
    },
  },
  {
    id: "desktop-picker",
    label: "Desktop model picker lists only the checked mock models",
    narrate: "On a wide window the model picker shows only the two checked models.",
    async run(ctx) {
      const page = ctx.page;
      ctx.expect(Boolean(page), "Playwright page available");
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(agentUrl(ctx), { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS });
      const trigger = page.locator('[data-testid="combined-model-selector"]:visible').first();
      await trigger.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await trigger.click();
      await page.getByTestId("model-picker").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await showMockRows(page);
      await ctx.shot("after");
      const listed = await listedMockModels(page);
      ctx.expect(listed.join(", ") === EXPECTED, `lists ${EXPECTED} (got ${listed.join(", ")})`);
      await page.keyboard.press("Escape");
      return `desktop picker: ${listed.join(", ")}`;
    },
  },
  {
    id: "phone-picker",
    label: "Phone Agent settings Model page lists only the checked mock models",
    narrate: "On a phone the Model page shows the same two models.",
    async run(ctx) {
      const page = ctx.page;
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(agentUrl(ctx), { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS });
      const trigger = page.locator('[data-testid="combined-model-selector"]:visible').first();
      await trigger.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await trigger.click();
      const modelRow = page.locator('[data-testid="agent-controls-model"]:visible').first();
      await modelRow.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await modelRow.click();
      await page.getByTestId("mobile-model-page").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await showMockRows(page);
      await ctx.shot("phone");
      const listed = await listedMockModels(page);
      ctx.expect(listed.join(", ") === EXPECTED, `lists ${EXPECTED} (got ${listed.join(", ")})`);
      return `phone Model page: ${listed.join(", ")}`;
    },
  },
];
