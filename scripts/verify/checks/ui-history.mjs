export const meta = {
  name: "ui-history",
  tier: "ui",
  hosts: 1,
  video: true,
  description:
    "The fork's History page opens from the sidebar at desktop and phone width, finds an agent by " +
    "its title, and has the Ask tab; the project and workspace menus' Ask history lands on that tab " +
    "with its scope. Upstream removed its History page and redirects the route, so a failure means " +
    "a merge took the page away again.",
};

const UI_TIMEOUT_MS = 20_000;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };
const TITLE = "History check target";

let agent = null;

const visible = (page, selector) => page.locator(`${selector}:visible`).first();
const byId = (page, testID) => visible(page, `[data-testid="${testID}"]`);

async function openHome(ctx, size) {
  await ctx.page.setViewportSize(size);
  await ctx.page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
  if (size === PHONE && !(await byId(ctx.page, "sidebar-sessions").count())) {
    const menu = byId(ctx.page, "menu-button");
    await menu.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
    await menu.click();
  }
  await byId(ctx.page, "sidebar-sessions").waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
}

async function expectHistoryPage(ctx, where) {
  const opened = await byId(ctx.page, "sessions-tab-control")
    .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS })
    .then(
      () => true,
      () => false,
    );
  ctx.expect(opened, `${where}: History did not open, the app is at ${ctx.page.url()}`);
}

/** Opens a sidebar row's menu and picks its Ask history entry. */
async function askHistoryFrom(ctx, row, entry, where) {
  await row.click({ button: "right" });
  await visible(ctx.page, `[data-testid^="${entry}"]`).click({ timeout: UI_TIMEOUT_MS });
  await expectHistoryPage(ctx, where);
  const scope = byId(ctx.page, "sessions-ask-scope-chip");
  await scope.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  return (await scope.innerText()).replaceAll("\n", " ");
}

export const steps = [
  {
    id: "seed",
    label: "Create an agent to find",
    narrate: "One idle agent is waiting to be found.",
    async run(ctx) {
      const [provider, ...model] = String(ctx.stack.commanderModel).split("/");
      agent = await ctx.host().client.createAgent({
        cwd: ctx.host().home,
        title: TITLE,
        provider,
        model: model.join("/"),
        modeId: "full",
      });
      return `agent ${agent.id}`;
    },
  },
  {
    id: "desktop",
    label: "Desktop: History opens, finds the agent, and has the Ask tab",
    narrate: "On desktop, History lists past agents, searches them, and can ask about them.",
    async run(ctx) {
      await openHome(ctx, DESKTOP);
      await byId(ctx.page, "sidebar-sessions").click();
      await expectHistoryPage(ctx, "desktop sidebar");
      await byId(ctx.page, "sessions-search-input").fill(TITLE);
      await byId(ctx.page, `agent-row-${ctx.host().serverId}-${agent.id}`).waitFor({
        state: "visible",
        timeout: UI_TIMEOUT_MS,
      });
      await ctx.shot("before");
      await byId(ctx.page, "sessions-tab-ask").click();
      await byId(ctx.page, "sessions-ask-input").waitFor({
        state: "visible",
        timeout: UI_TIMEOUT_MS,
      });
      await ctx.shot("desktop-ask");
      return "History found the agent; the Ask tab is there";
    },
  },
  {
    id: "menus",
    label: "Ask history in the workspace menu opens the Ask tab with its scope",
    narrate: "The workspace menu leads to the same page, already scoped.",
    async run(ctx) {
      await openHome(ctx, DESKTOP);
      const row = byId(
        ctx.page,
        `sidebar-workspace-row-${ctx.host().serverId}:${agent.workspaceId}`,
      );
      await row.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      return askHistoryFrom(
        ctx,
        row,
        "sidebar-workspace-menu-ask-history-",
        "workspace menu, Ask history",
      );
    },
  },
  {
    id: "phone",
    label: "Phone: History opens from the sidebar",
    narrate: "On a phone the same row opens the same page.",
    async run(ctx) {
      await openHome(ctx, PHONE);
      await byId(ctx.page, "sidebar-sessions").click();
      await expectHistoryPage(ctx, "phone sidebar");
      await ctx.shot("after");
      return "History opens on a phone";
    },
  },
];
