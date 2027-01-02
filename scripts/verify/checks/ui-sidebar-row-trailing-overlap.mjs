/** Nothing on a sidebar workspace row is drawn over anything else, in any state of the row. */
export const meta = {
  name: "ui-sidebar-row-trailing-overlap",
  tier: "ui",
  hosts: 2,
  video: false,
  description:
    "Compares the positions of what a sidebar workspace row draws at its right end (waiting " +
    "count, time, archive icon, menu, shortcut number) in every row state, theme and width: the " +
    "actions never overlap what is still visible, and the title never moves.",
};

const LONG =
  "Build Paseo artifacts feature from open-source artifacts research and ship it to every host";
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

/** What the page shows for each workspace. The count and time cannot be held still on a daemon. */
const ROWS = {
  count: { title: LONG, patch: { waitingOn: 2, status: "running" } },
  short: { title: "Short", patch: { waitingOn: 2, status: "done" } },
  wide: { title: `Wide count ${LONG}`, patch: { waitingOn: 128, status: "needs_input" } },
  unread: {
    title: `Unread ${LONG}`,
    patch: {
      waitingOn: 3,
      status: "attention",
      diffStat: { additions: 1234, deletions: 567 },
    },
  },
  pinned: {
    title: `Pinned ${LONG}`,
    patch: { waitingOn: 2, status: "failed", pinnedAt: minutesAgo(60) },
  },
  plain: { title: `No count ${LONG}`, patch: { waitingOn: 0, status: "running" } },
  archiving: {
    title: `Archiving ${LONG}`,
    patch: { waitingOn: 2, status: "running", archivingAt: minutesAgo(0) },
  },
};

const THEMES = ["mono", "dark", "light"];
const TRAILING = ["none", "timestamp"];
const WIDTHS = [320, 200];

/** Workspace key (`<serverId>:<workspaceId>`) by row name. */
const keys = {};

/** Runs before the app. `config` comes from sessionStorage so every load can use another one. */
function installPage() {
  const config = JSON.parse(sessionStorage.getItem("overlap-check") ?? "null");
  if (!config) return;

  const settings = JSON.parse(localStorage.getItem("@paseo:app-settings") ?? "{}");
  localStorage.setItem(
    "@paseo:app-settings",
    JSON.stringify({
      ...settings,
      theme: config.theme,
      sidebarWorkspaceTrailing: config.trailing,
    }),
  );
  localStorage.setItem(
    "panel-state",
    JSON.stringify({ version: 17, state: { sidebarWidth: config.width } }),
  );

  // Descriptors reach the app through JSON.parse whatever framing the socket uses.
  const parse = JSON.parse;
  const patch = (value) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.id === "string" && Object.hasOwn(config.patches, value.id)) {
      if ("workspaceKind" in value) Object.assign(value, config.patches[value.id]);
    }
    for (const child of Object.values(value)) patch(child);
  };
  JSON.parse = (text, reviver) => {
    const value = parse(text, reviver);
    patch(value);
    return value;
  };

  if (config.touch) {
    const touchPointer = {
      "(hover: hover) and (pointer: fine)": false,
      "(any-pointer: coarse)": true,
      "(pointer: coarse)": true,
    };
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const list = matchMedia(query);
      if (!(query in touchPointer)) return list;
      return new Proxy(list, {
        get(target, property) {
          if (property === "matches") return touchPointer[query];
          const member = Reflect.get(target, property, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
    };
  }

  // The translucent theme exists only in the macOS desktop app.
  if (config.theme === "mono" && !config.touch) {
    document.addEventListener("DOMContentLoaded", () => {
      // Stands in for the macOS vibrancy material behind the transparent window.
      const style = document.createElement("style");
      style.textContent = "html { background: #1e1e1e !important; }";
      document.head.append(style);
    });
    const nothing = async () => {};
    window.paseoDesktop = {
      platform: "darwin",
      windowChromeMode: "native-mac",
      invoke: async () => ({}),
      getPendingOpenProject: async () => null,
      browser: {
        profilePartition: "persist:paseo-verify",
        registerAttachedBrowser: nothing,
        unregisterWorkspaceBrowser: nothing,
        setWorkspaceActiveBrowser: nothing,
        focus: async () => true,
        executeAutomationCommand: async () => ({}),
        setShortcutPolicy: nothing,
        clearProfile: nothing,
        captureElement: async () => null,
        copyElement: async () => false,
        openDevTools: nothing,
      },
      browserEditor: {
        setInsecureOrigins: async () => ({ restartRequired: false }),
        getInsecureOrigins: async () => [],
      },
      events: { on: () => () => {} },
      window: {
        openNew: nothing,
        getCurrentWindow: () => ({
          minimize: nothing,
          close: nothing,
          toggleMaximize: nothing,
          isMaximized: async () => false,
          setFullscreen: nothing,
          isFullscreen: async () => false,
          updateChrome: nothing,
          onResized: () => () => {},
          setBadgeCount: nothing,
        }),
      },
      dialog: {},
      notification: {},
      opener: { openUrl: nothing },
      editor: {},
      webUtils: { getPathForFile: () => "" },
      menu: {},
      agentNavigation: { ready: async () => null },
    };
  }
}

/**
 * Everything the row draws, as boxes cut down to what is still visible. Content under the actions
 * is hidden by opacity, by a mask on itself (translucent theme) or by the scrim over it (opaque
 * themes); `faded` says a fade cuts through it.
 */
function measureRow(key) {
  const row = document.querySelector(`[data-testid="sidebar-workspace-row-${key}"]`);
  const scrim = row.querySelector('[data-testid="sidebar-workspace-trailing-scrim"]');
  const scrimSolidFrom = scrim
    ? scrim.getBoundingClientRect().left +
      Number(scrim.querySelector("linearGradient").getAttribute("x2"))
    : null;
  const badge = row.querySelector('[data-testid="sidebar-workspace-shortcut-badge"]');
  const badgeIsOpaque = badge && getComputedStyle(badge).backgroundColor.startsWith("rgb(");

  const visibleBox = (element, rect) => {
    let opacity = 1;
    let right = rect.right;
    let fadeFrom = Infinity;
    for (let node = element; node && node !== row; node = node.parentElement) {
      const style = getComputedStyle(node);
      opacity *= Number(style.opacity);
      const mask = /rgba\(0, 0, 0, 0\) ([\d.]+)px, .* ([\d.]+)px\)$/.exec(style.maskImage);
      if (!mask) continue;
      const edge = node.getBoundingClientRect().right;
      right = Math.min(right, edge - Number(mask[1]));
      fadeFrom = Math.min(fadeFrom, edge - Number(mask[2]));
    }
    const underScrim =
      scrim &&
      !scrim.contains(element) &&
      scrim.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING;
    if (underScrim) {
      right = Math.min(right, scrimSolidFrom);
      fadeFrom = Math.min(fadeFrom, scrim.getBoundingClientRect().left);
    }
    if (badgeIsOpaque && !badge.contains(element)) {
      right = Math.min(right, badge.getBoundingClientRect().left);
    }
    if (opacity === 0 || right - rect.left <= 0.5) return null;
    return {
      left: rect.left,
      right,
      top: rect.top,
      bottom: rect.bottom,
      faded: rect.right > fadeFrom + 0.5,
    };
  };

  const boxes = [];
  const walk = (element) => {
    if (element === scrim) return;
    if (element.tagName.toLowerCase() === "svg") {
      boxes.push({ element, rect: element.getBoundingClientRect() });
      return;
    }
    for (const child of element.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) walk(child);
      else if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) {
        // The text's own line, cut to the box that clips it.
        const range = document.createRange();
        range.selectNodeContents(child);
        const text = range.getBoundingClientRect();
        const clip = element.getBoundingClientRect();
        boxes.push({
          element,
          rect: {
            left: Math.max(text.left, clip.left),
            right: Math.min(text.right, clip.right),
            top: text.top,
            bottom: text.bottom,
          },
        });
      }
    }
  };
  walk(row);

  const nameOf = (element) => {
    const id = element.closest("[data-testid]").getAttribute("data-testid");
    if (id.startsWith("sidebar-workspace-row-")) return element.textContent || "icon";
    return id.replace("sidebar-workspace-", "").replace(`-${key}`, "");
  };
  const content = [];
  for (const { element, rect } of boxes) {
    const box = visibleBox(element, rect);
    if (box) content.push({ name: nameOf(element), ...box });
  }
  const title = row
    .querySelector(`[data-testid="sidebar-workspace-title-${key}"]`)
    .getBoundingClientRect();
  return { content, title: { left: title.left, right: title.right, top: title.top } };
}

const isAction = (box) => /^(archive-button|kebab)$/.test(box.name);

/** The rules every state is held to, as a list of what broke. */
function findProblems({ where, row, state, measured, rest }) {
  const problems = [];
  const { content, title } = measured;
  const overlap = (a, b) =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
  const at = (box) => `${box.name} ${box.left.toFixed(1)}..${box.right.toFixed(1)}`;

  for (let i = 0; i < content.length; i++) {
    for (const other of content.slice(i + 1)) {
      const a = content[i];
      if (!overlap(a, other)) continue;
      // The ring and its number are both drawn in the count, and a row's icon can hold two marks.
      if (a.name === other.name) continue;
      problems.push(`${where} ${row}/${state}: ${at(a)} overlaps ${at(other)}`);
    }
  }
  const count = content.filter((box) => box.name === "waiting-count");
  if (count.some((box) => box.faded)) {
    problems.push(`${where} ${row}/${state}: the fade cuts the count in half`);
  }
  if (rest) {
    for (const edge of ["left", "right", "top"]) {
      if (Math.abs(title[edge] - rest.title[edge]) > 0.5) {
        problems.push(
          `${where} ${row}/${state}: title ${edge} moved ${rest.title[edge]} -> ${title[edge]}`,
        );
      }
    }
  }
  return problems;
}

function rowLocator(page, name) {
  return page.locator(`[data-testid="sidebar-workspace-row-${keys[name]}"]`);
}

/** Off the sidebar, so no row is hovered. */
async function pointerAway(page) {
  await page.mouse.move(900, 400);
  await page.waitForTimeout(60);
}

async function measure(page, name) {
  return page.evaluate(measureRow, keys[name]);
}

async function loadApp(ctx, config) {
  const { page } = ctx;
  const patches = {};
  for (const [name, row] of Object.entries(ROWS)) {
    patches[keys[name].split(":").at(-1)] = { statusEnteredAt: minutesAgo(12), ...row.patch };
  }
  await page.goto(`${ctx.host().httpUrl}/favicon.ico`);
  await page.evaluate(
    (value) => {
      sessionStorage.setItem("overlap-check", JSON.stringify(value));
      localStorage.removeItem("last-workspace-selection");
    },
    { ...config, patches },
  );
  await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (config.touch) {
    await page.getByRole("button", { name: "Open menu" }).first().click({ timeout: 30_000 });
  }
  const workspacesView = page.locator('[data-testid="sidebar-view-toggle-workspaces"]:visible');
  await workspacesView.first().click({ timeout: 30_000 });
  await rowLocator(page, "count").waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
}

async function shotRow(ctx, name, label) {
  const box = await rowLocator(ctx.page, name).boundingBox();
  const file = `${ctx.artifactsDir}/shots/${label}.png`;
  await ctx.page.screenshot({
    path: file,
    clip: {
      x: Math.max(0, box.x - 8),
      y: box.y - 6,
      width: box.width + 16,
      height: box.height + 12,
    },
  });
  return file;
}

function report(ctx, problems, checked) {
  for (const problem of problems) ctx.log(`  ${problem}`);
  ctx.expect(
    problems.length === 0,
    `${problems.length} problem(s) in ${checked} row states, first: ${problems.slice(0, 4).join(" | ")}`,
  );
  return `${checked} row states, nothing overlaps and no title moved`;
}

/** Hovers, opens the menu, holds the shortcut key and focuses the row, measuring each. */
async function checkRowStates(ctx, { where, name, theme, shots }) {
  const { page } = ctx;
  const row = rowLocator(page, name);
  const problems = [];
  let checked = 0;
  const check = async (state, rest) => {
    const measured = await measure(page, name);
    problems.push(...findProblems({ where, row: name, state, measured, rest }));
    checked += 1;
    if (shots) await shotRow(ctx, name, `${where}-${name}-${state}`.replaceAll(" ", "-"));
    return measured;
  };
  const expectBox = (measured, state, box, shown) => {
    if (measured.content.some((item) => item.name === box) === shown) return;
    problems.push(`${where} ${name}/${state}: ${box} should ${shown ? "" : "not "}show`);
  };
  const hasCount = ROWS[name].patch.waitingOn > 0;

  // A spinner takes the actions' place until the row leaves the list.
  if (ROWS[name].patch.archivingAt) {
    await row.scrollIntoViewIfNeeded();
    await pointerAway(page);
    const resting = await check("archiving", null);
    expectBox(resting, "archiving", "workspace-archive-pending-indicator", true);
    await row.hover({ position: { x: 60, y: 14 } });
    await page.waitForTimeout(60);
    await check("archiving-hover", resting);
    return { problems, checked };
  }

  await row.scrollIntoViewIfNeeded();
  await pointerAway(page);
  const rest = await check("rest", null);
  expectBox(rest, "rest", "waiting-count", hasCount);

  await row.hover({ position: { x: 60, y: 14 } });
  await page.waitForTimeout(60);
  const hovered = await check("hover", rest);
  expectBox(hovered, "hover", "archive-button", true);
  expectBox(hovered, "hover", "kebab", true);

  // The open menu counts as part of the row, so the row stays hovered while the pointer is in it.
  await page.locator(`[data-testid="sidebar-workspace-kebab-${keys[name]}"]`).click();
  await pointerAway(page);
  const menuOpen = await check("menu-open", rest);
  expectBox(menuOpen, "menu-open", "kebab", true);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  await row.hover({ position: { x: 60, y: 14 } });

  const modifier = theme === "mono" ? "Meta" : "Alt";
  await pointerAway(page);
  await page.keyboard.down(modifier);
  await page.waitForTimeout(400);
  await check("shortcut-held", rest);
  await page.keyboard.up(modifier);

  await row.focus();
  const focused = await check("keyboard-focus", rest);
  expectBox(focused, "keyboard-focus", "waiting-count", hasCount);
  await row.blur();
  return { problems, checked };
}

export const steps = [
  {
    id: "seed",
    label: "Create the workspaces",
    narrate: "Workspaces with a waiting count, and one without.",
    async run(ctx) {
      const { client } = ctx.host();
      for (const [name, row] of Object.entries(ROWS)) {
        const created = await client.createWorkspace({
          source: { kind: "directory", path: ctx.fixtureRepo },
          title: row.title,
        });
        keys[name] = created.workspace.id;
      }
      const page = ctx.page;
      await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const serverId = await page.evaluate(
        () => JSON.parse(localStorage.getItem("@paseo:daemon-registry"))[0].serverId,
      );
      for (const name of Object.keys(keys)) keys[name] = `${serverId}:${keys[name]}`;
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.addInitScript(installPage);
      return `${Object.keys(keys).length} workspaces`;
    },
  },
  {
    id: "reported-row",
    label: "The reported row: long title, count of 2, translucent theme",
    narrate: "Hovering the row hides the count behind the archive icon and menu.",
    async run(ctx) {
      await loadApp(ctx, { theme: "mono", trailing: "none", width: 320 });
      await pointerAway(ctx.page);
      await ctx.shot("before");
      await rowLocator(ctx.page, "count").hover({ position: { x: 60, y: 14 } });
      await ctx.page.waitForTimeout(100);
      await ctx.shot("after");
      const { problems, checked } = await checkRowStates(ctx, {
        where: "mono none 320",
        name: "count",
        theme: "mono",
        shots: true,
      });
      return report(ctx, problems, checked);
    },
  },
  {
    id: "matrix",
    label: "Every row, theme, width and trailing setting",
    narrate: "The same holds in every theme and width, with and without the time.",
    async run(ctx) {
      const problems = [];
      let checked = 0;
      for (const theme of THEMES) {
        for (const trailing of TRAILING) {
          for (const width of WIDTHS) {
            const where = `${theme} ${trailing} ${width}`;
            await loadApp(ctx, { theme, trailing, width });
            for (const name of Object.keys(ROWS)) {
              const result = await checkRowStates(ctx, {
                where,
                name,
                theme,
                shots: name === "count" || name === "plain",
              });
              problems.push(...result.problems);
              checked += result.checked;
            }
          }
        }
      }
      return report(ctx, problems, checked);
    },
  },
  {
    id: "selected",
    label: "The open workspace's row, at rest and hovered",
    narrate: "The selected row behaves the same.",
    async run(ctx) {
      const { page } = ctx;
      const problems = [];
      for (const theme of THEMES) {
        await loadApp(ctx, { theme, trailing: "timestamp", width: 320 });
        const row = rowLocator(page, "count");
        await row.click({ position: { x: 100, y: 14 } });
        await page.waitForFunction(
          (key) =>
            document
              .querySelector(`[data-testid="sidebar-workspace-row-${key}"]`)
              ?.getAttribute("aria-selected") === "true",
          keys.count,
          { timeout: 30_000 },
        );
        const where = `${theme} selected`;
        await pointerAway(page);
        await page.waitForTimeout(400);
        const rest = await measure(page, "count");
        problems.push(...findProblems({ where, row: "count", state: "rest", measured: rest }));
        await shotRow(ctx, "count", `${theme}-selected-rest`);
        await row.hover({ position: { x: 60, y: 14 } });
        await page.waitForTimeout(100);
        const measured = await measure(page, "count");
        problems.push(...findProblems({ where, row: "count", state: "hover", measured, rest }));
        await shotRow(ctx, "count", `${theme}-selected-hover`);
      }
      return report(ctx, problems, THEMES.length * 2);
    },
  },
  {
    id: "phone",
    label: "Touch layout at phone width",
    narrate: "On a phone the menu has its own space, so the count stays readable beside it.",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize({ width: 390, height: 844 });
      const problems = [];
      let checked = 0;
      for (const theme of THEMES) {
        for (const trailing of TRAILING) {
          const where = `phone ${theme} ${trailing}`;
          await loadApp(ctx, { theme, trailing, width: 320, touch: true });
          for (const [name, row] of Object.entries(ROWS)) {
            // Centred: the phone sidebar floats its controls over the list's end.
            await rowLocator(page, name).evaluate((element) =>
              element.scrollIntoView({ block: "center" }),
            );
            await page.waitForTimeout(60);
            const measured = await measure(page, name);
            problems.push(...findProblems({ where, row: name, state: "rest", measured }));
            if (name === "count") {
              await shotRow(ctx, name, where.replaceAll(" ", "-"));
              await ctx.shot(`${where} screen`.replaceAll(" ", "-"));
            }
            const count = measured.content.some((box) => box.name === "waiting-count");
            if (count !== row.patch.waitingOn > 0) problems.push(`${where} ${name}: count missing`);
            if (!row.patch.archivingAt && !measured.content.some(isAction)) {
              problems.push(`${where} ${name}: menu missing`);
            }
            checked += 1;
          }
        }
      }
      return report(ctx, problems, checked);
    },
  },
];
