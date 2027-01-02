import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const meta = {
  name: "vscode-glass-theme",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "The glass style Paseo injects into VS Code Web leaves no opaque block in any part of the " +
    "installed code-server's workbench, keeps popups readable, and goes away again. Run it after " +
    "a code-server update: a VS Code redesign brings new surfaces.",
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const GLASS_MODULE = path.join(
  repoRoot,
  "packages/app/src/desktop/browser/pane/browser-editor-glass.electron.ts",
);
const CODE_SERVER = path.join(os.homedir(), ".local/bin/code-server");

const PALETTE = {
  overlay: "rgba(46, 46, 46, 0.95)",
  activeTab: "rgba(255, 255, 255, 0.08)",
  inactiveActiveTab: "rgba(255, 255, 255, 0.045)",
  input: "rgba(255, 255, 255, 0.08)",
  raised: "rgba(255, 255, 255, 0.045)",
  rowHover: "rgba(255, 255, 255, 0.06)",
  rowSelected: "rgba(255, 255, 255, 0.09)",
};

const REGIONS = {
  "title bar": ".part.titlebar",
  "command box": ".command-center-center",
  "activity bar": ".part.activitybar",
  "side bar": ".part.sidebar",
  "secondary side bar": ".part.auxiliarybar",
  "tab strip": ".part.editor .tabs-and-actions-container",
  breadcrumbs: ".part.editor .breadcrumbs-below-tabs",
  "code editor": ".part.editor .monaco-editor .editor-scrollable",
  "overview ruler": ".part.editor canvas.decorationsOverviewRuler",
  "panel header": ".part.panel > .title",
  terminal: ".part.panel .xterm-screen",
  "status bar": ".part.statusbar",
};

/** Above this, a pixel hides most of the pane behind it. Paseo's washes stay below 0.1. */
const OPAQUE_ALPHA = 0.5;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function applyGlass(page, palette) {
  const { buildBrowserEditorGlassScript } = await import(GLASS_MODULE);
  await page.evaluate(buildBrowserEditorGlassScript(palette));
}

/**
 * The share of opaque pixels in each region, from a screenshot without a page background. Pixels
 * catch what computed styles miss, such as the terminal's WebGL canvas.
 */
async function opaqueShares(page, regions) {
  const boxes = await page.evaluate((selectors) => {
    const found = {};
    for (const [name, selector] of Object.entries(selectors)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      if (box && box.width > 0 && box.height > 0) {
        found[name] = [box.x, box.y, box.width, box.height].map(Math.round);
      }
    }
    return found;
  }, regions);
  const png = await page.screenshot({ omitBackground: true });
  const reader = await page.context().newPage();
  try {
    return await reader.evaluate(
      async ({ base64, boxes: rects, threshold }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        const shares = {};
        for (const [name, [x, y, width, height]] of Object.entries(rects)) {
          const { data } = context.getImageData(x, y, width, height);
          let opaque = 0;
          for (let i = 3; i < data.length; i += 4) if (data[i] > threshold * 255) opaque++;
          shares[name] = opaque / (data.length / 4);
        }
        return shares;
      },
      { base64: png.toString("base64"), boxes, threshold: OPAQUE_ALPHA },
    );
  } finally {
    await reader.close();
  }
}

function describe(shares) {
  return Object.entries(shares)
    .map(([name, share]) => `${name} ${Math.round(share * 100)}%`)
    .join(", ");
}

export const steps = [
  {
    id: "open-vscode",
    label: "Open a throwaway VS Code Web with every part visible",
    narrate: "A private code-server, so the live one and its settings are not involved.",
    async run(ctx) {
      ctx.expect(fs.existsSync(CODE_SERVER), `code-server is installed at ${CODE_SERVER}`);
      const root = fs.mkdtempSync(path.join(ctx.stack.runDir, "vscode-glass-"));
      const project = path.join(root, "project");
      ctx.settingsFile = path.join(root, "data/User/settings.json");
      fs.mkdirSync(path.dirname(ctx.settingsFile), { recursive: true });
      fs.mkdirSync(project);
      const code = Array.from({ length: 80 }, (_, i) => `export const value${i} = ${i};`);
      fs.writeFileSync(path.join(project, "code.ts"), `${code.join("\n")}\n`);
      ctx.settings = JSON.stringify({
        "workbench.colorTheme": "Dark 2026",
        "workbench.startupEditor": "none",
        "workbench.secondarySideBar.defaultVisibility": "visible",
        "terminal.integrated.gpuAcceleration": "on",
        "chat.disableAIFeatures": true,
        // The project sits inside this checkout; the prompt about it would cover two regions.
        "git.openRepositoryInParentFolders": "never",
      });
      fs.writeFileSync(ctx.settingsFile, ctx.settings);

      const port = await freePort();
      const server = spawn(
        CODE_SERVER,
        [
          `--bind-addr=127.0.0.1:${port}`,
          "--auth=none",
          "--disable-telemetry",
          "--disable-update-check",
          "--disable-workspace-trust",
          `--user-data-dir=${path.join(root, "data")}`,
          `--extensions-dir=${path.join(root, "extensions")}`,
        ],
        { stdio: "ignore", detached: true },
      );
      ctx.stopCodeServer = () => {
        try {
          process.kill(-server.pid);
        } catch {
          // Already gone.
        }
      };
      process.once("exit", ctx.stopCodeServer);

      const url = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 30_000;
      while (!(await fetch(`${url}/healthz`).catch(() => null))?.ok) {
        ctx.expect(Date.now() < deadline, "code-server answers within 30 s");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      const { page } = ctx;
      await page.goto(`${url}/?folder=${project}`);
      await page.locator(".explorer-folders-view").getByText("code.ts").dblclick();
      await page.locator(".part.editor .monaco-editor .view-line").first().waitFor();
      await page.keyboard.press("Control+Backquote");
      await page.locator(".part.panel .xterm-screen canvas").first().waitFor({ state: "attached" });
      // The shell's name appears once it runs, so the terminal has drawn its prompt.
      await page
        .locator(".part.panel .single-terminal-tab", { hasText: /\w/ })
        .waitFor({ timeout: 60_000 });
      await page.waitForTimeout(2_000);
      return url;
    },
  },
  {
    id: "regions-clear",
    label: "No part of the workbench is an opaque block",
    narrate: "Every region lets the pane behind it through.",
    async run(ctx) {
      await ctx.shot("before");
      await applyGlass(ctx.page, PALETTE);
      await ctx.page.waitForTimeout(1_000);
      await ctx.shot("after");
      const shares = await opaqueShares(ctx.page, REGIONS);
      const missing = Object.keys(REGIONS).filter((name) => !(name in shares));
      ctx.expect(missing.length === 0, `every region is on screen; missing: ${missing.join(", ")}`);
      // Text, icons, and the scrollbar over the overview ruler are opaque. Together they cover less
      // than half of any region.
      const blocks = Object.entries(shares).filter(([, share]) => share > 0.5);
      ctx.expect(
        blocks.length === 0,
        `opaque blocks: ${describe(Object.fromEntries(blocks))} (all: ${describe(shares)})`,
      );
      return `opaque pixels: ${describe(shares)}`;
    },
  },
  {
    id: "popups-solid",
    label: "Quick Open stays readable over the editor",
    narrate: "Popups keep a dense fill.",
    async run(ctx) {
      await ctx.page.keyboard.press("Control+KeyP");
      await ctx.page.locator(".quick-input-widget .monaco-list-row").first().waitFor();
      await ctx.page.waitForTimeout(1_000);
      const shares = await opaqueShares(ctx.page, { "quick open": ".quick-input-widget" });
      await ctx.page.keyboard.press("Escape");
      ctx.expect(shares["quick open"] > 0.95, `quick open is dense: ${describe(shares)}`);
      return describe(shares);
    },
  },
  {
    id: "glass-off",
    label: "Leaving the glass theme restores VS Code's own theme live",
    narrate: "Without the style every region is opaque again, and no setting was written.",
    async run(ctx) {
      try {
        await applyGlass(ctx.page, null);
        await ctx.page.waitForTimeout(1_000);
        const shares = await opaqueShares(ctx.page, REGIONS);
        const clear = Object.entries(shares).filter(([, share]) => share < 0.99);
        ctx.expect(clear.length === 0, `still see-through: ${describe(Object.fromEntries(clear))}`);
        ctx.expect(
          fs.readFileSync(ctx.settingsFile, "utf8") === ctx.settings,
          "the user's settings.json is untouched",
        );
        return "all regions opaque, settings.json unchanged";
      } finally {
        ctx.stopCodeServer();
      }
    },
  },
];
