export const meta = {
  name: "ui-plan-usage",
  tier: "ui",
  hosts: 1,
  video: true,
  description:
    "The fork's Plan usage is in all of its places at desktop and phone width: a button in the " +
    "sidebar, an agent's context window details, and Settings > host > Usage. Upstream's usage UI " +
    "is in none of them (footer icon, overflow and More row, summary row, modal, settings cards). " +
    "A failure means a merge dropped the fork's feature, not that this check is out of date: " +
    "upstream has replaced each of these places once.",
};

const UI_TIMEOUT_MS = 20_000;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };
// spacing[2]: the nav rows' top padding and the rows' horizontal inset.
const EXPECTED_INSET = 8;
/** Everything upstream's usage UI renders: entries, summary row, modal and settings cards. */
const UPSTREAM_USAGE = [
  "sidebar-usage-icon",
  "sidebar-usage",
  "sidebar-usage-pinned-window",
  "usage-modal",
  "usage-card",
  "usage-refresh-all",
];

let agent = null;

const visible = (page, testID) => page.locator(`[data-testid="${testID}"]:visible`);

async function expectNoUpstreamUsage(ctx, where) {
  for (const testID of UPSTREAM_USAGE) {
    const count = await visible(ctx.page, testID).count();
    ctx.expect(count === 0, `${where}: upstream's usage UI is back (${testID})`);
  }
}

/** Waits for one of the fork's views; its absence is the failure this check exists for. */
async function expectPlanUsage(ctx, testID, where) {
  const view = visible(ctx.page, testID).first();
  const shown = await view.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS }).then(
    () => true,
    () => false,
  );
  ctx.expect(shown, `${where}: the fork's Plan usage is missing (${testID})`);
  return view;
}

async function openSidebar(ctx, size) {
  const page = ctx.page;
  await page.setViewportSize(size);
  await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
  if (size === PHONE && (await visible(page, "sidebar-search-input").count()) === 0) {
    const menu = visible(page, "menu-button").first();
    await menu.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
    await menu.click();
  }
  await visible(page, "sidebar-search-input")
    .first()
    .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
}

/** The search field's insets, which the removed usage summary once upset. */
async function expectSearchField(ctx) {
  const geometry = await ctx.page.evaluate(() => {
    const rect = (testID) =>
      [...document.querySelectorAll(`[data-testid="${testID}"]`)]
        .map((el) => ({ el, box: el.getBoundingClientRect() }))
        .find(({ box }) => box.width > 0 && box.height > 0);
    const field = rect("sidebar-search-bar").el.firstElementChild.getBoundingClientRect();
    const divider = rect("sidebar-nav-separator").box;
    const footer = rect("sidebar-footer").box;
    return {
      gapBelowDivider: Math.round(field.top - divider.bottom),
      leftInset: Math.round(field.left - footer.left),
      rightInset: Math.round(footer.right - field.right),
    };
  });
  ctx.expect(
    Object.values(geometry).every((value) => value === EXPECTED_INSET),
    `search field insets ${JSON.stringify(geometry)}, expected ${EXPECTED_INSET}px each`,
  );
}

async function openAgentDetails(ctx) {
  const page = ctx.page;
  const host = ctx.host();
  await page.goto(
    `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(agent.workspaceId)}?open=agent:${encodeURIComponent(agent.id)}`,
    { waitUntil: "domcontentloaded", timeout: 15_000 },
  );
  const meter = visible(page, "context-window-meter").first();
  await meter.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  return meter;
}

async function expectUsageSettings(ctx, where) {
  const host = ctx.host();
  await ctx.page.goto(`${host.httpUrl}/settings/hosts/${encodeURIComponent(host.serverId)}/usage`, {
    waitUntil: "domcontentloaded",
    timeout: 15_000,
  });
  await expectPlanUsage(ctx, "provider-usage-card", where);
  await expectNoUpstreamUsage(ctx, where);
}

export const steps = [
  {
    id: "seed",
    label: "Create an agent that never runs",
    narrate: "An idle agent gives the chat its context ring.",
    async run(ctx) {
      const [provider, ...model] = String(ctx.stack.commanderModel).split("/");
      agent = await ctx.host().client.createAgent({
        cwd: ctx.host().home,
        title: "Plan usage check",
        provider,
        model: model.join("/"),
        modeId: "full",
      });
      return `agent ${agent.id}`;
    },
  },
  {
    id: "desktop-sidebar",
    label: "Desktop sidebar: the gauge opens Plan usage, upstream's icon is gone",
    narrate: "On desktop the gauge at the bottom of the sidebar opens our Plan usage.",
    async run(ctx) {
      await openSidebar(ctx, DESKTOP);
      await visible(ctx.page, "sidebar-footer").first().waitFor({ timeout: UI_TIMEOUT_MS });
      // Give a usage summary time to load reports and render if it still existed.
      await ctx.page.waitForTimeout(4_000);
      await expectSearchField(ctx);
      const overflow = visible(ctx.page, "sidebar-footer-overflow").first();
      if (await overflow.count()) {
        await overflow.click();
        await ctx.page.waitForTimeout(500);
        await expectNoUpstreamUsage(ctx, "desktop sidebar overflow");
        await ctx.page.keyboard.press("Escape");
      }
      await (await expectPlanUsage(ctx, "sidebar-provider-usage", "desktop sidebar")).click();
      await expectPlanUsage(ctx, "sidebar-provider-usage-menu", "desktop sidebar popup");
      await expectNoUpstreamUsage(ctx, "desktop sidebar");
      await ctx.shot("before");
      await ctx.page.keyboard.press("Escape");
      return "gauge opens Plan usage; no upstream entry";
    },
  },
  {
    id: "desktop-context",
    label: "Desktop: hovering the context ring shows Plan usage",
    narrate: "Hovering the context ring lists the plan usage of the agent's accounts.",
    async run(ctx) {
      const meter = await openAgentDetails(ctx);
      await meter.hover();
      await expectPlanUsage(ctx, "context-window-plan-usage", "desktop context details");
      await expectNoUpstreamUsage(ctx, "desktop context details");
      await ctx.shot("desktop-context");
      return "context details show Plan usage";
    },
  },
  {
    id: "desktop-settings",
    label: "Desktop settings: host > Usage is Plan usage, Sidebar has no Usage item",
    narrate: "The host's Usage page in Settings is ours too.",
    async run(ctx) {
      await expectUsageSettings(ctx, "desktop settings");
      await ctx.shot("desktop-settings");
      await ctx.page.goto(`${ctx.host().httpUrl}/settings/sidebar`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await visible(ctx.page, "settings-detail-header-title")
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const usageRow = await visible(ctx.page, "sidebar-nav-item-usage").count();
      ctx.expect(usageRow === 0, "Settings > Sidebar offers upstream's usage summary again");
      return "host > Usage shows Plan usage";
    },
  },
  {
    id: "phone-sidebar",
    label: "Phone sidebar: the gauge in the bottom bar opens Plan usage",
    narrate: "On a phone the gauge sits in the bottom bar, one tap away.",
    async run(ctx) {
      await openSidebar(ctx, PHONE);
      const gauge = await expectPlanUsage(ctx, "sidebar-provider-usage", "phone sidebar");
      await ctx.shot("phone-sidebar");
      await visible(ctx.page, "sidebar-more").first().click();
      await visible(ctx.page, "sidebar-more-archived")
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await expectNoUpstreamUsage(ctx, "phone More sheet");
      await ctx.page.mouse.click(PHONE.width / 2, 40);
      await visible(ctx.page, "sidebar-more-archived")
        .first()
        .waitFor({ state: "hidden", timeout: UI_TIMEOUT_MS });
      await gauge.click();
      await expectPlanUsage(ctx, "sidebar-provider-usage-menu-content", "phone sidebar sheet");
      await expectNoUpstreamUsage(ctx, "phone sidebar");
      await ctx.shot("after");
      return "gauge opens Plan usage; More has no upstream row";
    },
  },
  {
    id: "phone-context-settings",
    label: "Phone: the context sheet and Settings show Plan usage",
    narrate: "The context sheet and the settings page show it on a phone as well.",
    async run(ctx) {
      await (await openAgentDetails(ctx)).click();
      await expectPlanUsage(ctx, "context-window-plan-usage", "phone context sheet");
      await expectNoUpstreamUsage(ctx, "phone context sheet");
      await ctx.shot("phone-context");
      await expectUsageSettings(ctx, "phone settings");
      await ctx.shot("phone-settings");
      return "context sheet and settings show Plan usage";
    },
  },
];
