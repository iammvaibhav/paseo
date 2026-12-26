import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const meta = {
  name: "open-artifacts",
  tier: "ui",
  hosts: 1,
  video: true,
  artifactsPlugin: true,
  description:
    "An artifact an agent made shows live in its chat, in the Explorer's Artifacts tab (pin, copy link) and in a workspace tab; a comment written on it reaches the agent and the answer lands in the thread. Needs a built open-artifacts checkout in OPEN_ARTIFACTS_SOURCE.",
};

const UI_TIMEOUT_MS = 30_000;
const TITLE = "Launch plan";
const PAGE_TITLE = "Costs";
const ANSWER = "Thursday is a public holiday.";
const PAGE = `<!doctype html><title>${TITLE}</title><body style="font:18px system-ui;padding:24px;background:#fff;color:#111"><h1>${TITLE}</h1><p id="a">We ship on Friday.</p></body>`;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const serverRequire = createRequire(path.join(repoRoot, "packages/server/package.json"));

const state = { origin: "", token: "", artifactId: "", agentId: "", workspaceId: "", site: null };

/** Three ports in a row: the dev stack's proxy, site and bridge. */
async function freePorts() {
  for (let port = 21_000 + (process.pid % 20_000); ; port += 3) {
    const free = await Promise.all([port, port + 1, port + 2].map(isFree));
    if (free.every(Boolean)) return port;
  }
}

function isFree(port) {
  const probe = Promise.withResolvers();
  const server = net.createServer();
  server.once("error", () => probe.resolve(false));
  server.listen(port, "127.0.0.1", () => server.close(() => probe.resolve(true)));
  return probe.promise;
}

async function waitFor(read, message, timeoutMs = UI_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read().catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(message);
}

/** What an agent's tool call does: through the bridge's MCP endpoint. */
async function tool(name, args) {
  const response = await fetch(`${state.origin}/paseo/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${state.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const { result } = await response.json();
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function listArtifacts() {
  const response = await fetch(`${state.origin}/paseo/artifacts`);
  return (await response.json()).artifacts;
}

/** The artifact's own frames inside one of Paseo's frames: the site's shell and the page. */
async function artifactFrames(page, frameSelector) {
  const element = await page.locator(frameSelector).first().elementHandle();
  const outer = await element.contentFrame();
  const shell = outer.childFrames()[0];
  const content = shell?.childFrames()[0];
  return content && (await content.locator("#a").count()) ? { outer, shell, content } : null;
}

/** The agent's `show_page` call for its costs page, as each version of it lands in the chat. */
function shownPage(callId, text) {
  return {
    type: "tool_call",
    callId,
    name: "show_page",
    status: "completed",
    error: null,
    detail: {
      type: "unknown",
      input: {
        title: PAGE_TITLE,
        html: `<h2>${PAGE_TITLE}</h2><p id="text">${text}</p><div id="chart" style="height:200px"></div><script>paseo.chart("#chart",{xAxis:{type:"category",data:["a","b"]},yAxis:{},series:[{type:"bar",data:[1,2]}]})</script><div style="height:600px"></div><p>End</p>`,
      },
      output: { content: [] },
    },
  };
}

export const steps = [
  {
    id: "service",
    label: "Run open-artifacts and the bridge against this Paseo",
    narrate: "Open Artifacts runs as its own service, with a small bridge to Paseo.",
    async run(ctx) {
      const source = process.env.OPEN_ARTIFACTS_SOURCE;
      ctx.expect(Boolean(source), "set OPEN_ARTIFACTS_SOURCE to a built open-artifacts checkout");
      const host = ctx.host();
      const { hashSync } = serverRequire("bcryptjs");
      const paseoToken = randomBytes(24).toString("hex");
      const configPath = path.join(host.home, "config.json");
      const config = JSON.parse(await fsp.readFile(configPath, "utf8"));
      config.daemon ??= {};
      config.daemon.mcp ??= {};
      config.daemon.mcp.remoteClients = [
        { name: "open-artifacts", tokenHash: hashSync(paseoToken, 4) },
      ];
      await fsp.writeFile(configPath, JSON.stringify(config, null, 2));

      const data = path.join(ctx.stack.runDir, "open-artifacts");
      await fsp.mkdir(data, { recursive: true });
      const tokenFile = path.join(data, "paseo-token");
      await fsp.writeFile(tokenFile, paseoToken, { mode: 0o600 });
      const port = await freePorts();
      state.origin = `http://localhost:${port}`;
      const args = {
        "--source": source,
        "--port": String(port),
        "--data": data,
        "--paseo-url": `${host.httpUrl}/mcp/fleet`,
        "--paseo-token-file": tokenFile,
        "--paseo-origins": host.httpUrl,
      };
      state.site = spawn(
        process.execPath,
        [
          path.join(repoRoot, "scripts/open-artifacts/dev-stack.mjs"),
          ...Object.entries(args).flat(),
        ],
        { stdio: "ignore" },
      );
      process.once("exit", () => state.site.kill("SIGTERM"));
      await waitFor(listArtifacts, "open-artifacts did not start");
      state.token = JSON.parse(
        await fsp.readFile(path.join(data, "dev-secrets.json"), "utf8"),
      ).bridge;

      // The plugin's address setting, as Settings would save it.
      const settings = path.join(host.home, "plugin-settings", "open-artifacts");
      await fsp.mkdir(settings, { recursive: true });
      await fsp.writeFile(
        path.join(settings, "site.json"),
        JSON.stringify({ version: 1, values: { origin: state.origin } }),
      );
      return state.origin;
    },
  },
  {
    id: "seed",
    label: "An agent makes an artifact",
    narrate: "An agent makes a page and links it to its workspace.",
    async run(ctx) {
      const { client } = ctx.host();
      const created = await tool("Artifact", {
        action: "publish",
        title: TITLE,
        type_url: "open-artifacts://type/page",
      });
      state.artifactId = created.url.split("/").at(-1);
      await tool("Artifact", {
        action: "publish",
        url: created.url,
        files: { "index.html": PAGE },
      });

      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: ctx.fixtureRepo },
        title: "Artifacts",
      });
      state.workspaceId = workspace.id;
      const parameters = {
        action: "publish",
        title: TITLE,
        type_url: "open-artifacts://type/page",
      };
      const agent = await client.createAgent({
        provider: "mock",
        cwd: ctx.fixtureRepo,
        workspaceId: state.workspaceId,
        title: "Launch planner",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "Write a launch plan I can comment on",
        featureValues: {
          mockTimelineTurns: [
            [
              {
                type: "tool_call",
                callId: "make",
                name: "toolhive_call_tool",
                status: "completed",
                error: null,
                detail: {
                  type: "unknown",
                  input: { tool_name: "open_artifacts-Artifact", parameters },
                  output: { content: [{ type: "text", text: JSON.stringify(created) }] },
                },
              },
              shownPage("page-1", "Costs are 100."),
              { type: "assistant_message", text: "The launch plan is ready.", messageId: "ready" },
            ],
            [{ type: "assistant_message", text: ANSWER, messageId: "answer" }],
            [
              shownPage("page-2", "Costs are 200."),
              { type: "assistant_message", text: "Costs updated.", messageId: "costs" },
            ],
          ],
        },
      });
      state.agentId = agent.id;
      await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle", 20_000);
      // A real agent passes its id when it publishes; the mock existed only afterwards.
      const response = await fetch(`${state.origin}/paseo/artifacts/${state.artifactId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answererId: agent.id }),
      });
      ctx.expect(response.ok, `linking the artifact answered ${response.status}`);
      const [artifact] = await listArtifacts();
      ctx.expect(
        artifact.maker?.workspaceId === state.workspaceId,
        `the artifact is linked to ${JSON.stringify(artifact.maker)}`,
      );
      return state.artifactId;
    },
  },
  {
    id: "chat",
    label: "The chat shows the live artifact",
    narrate: "The artifact shows inside the chat, live.",
    async run(ctx) {
      const { page } = ctx;
      const host = ctx.host();
      await page.goto(
        `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(state.agentId)}`,
      );
      // Paseo asks once per host before it runs a plugin in the app.
      await page.getByRole("button", { name: "Allow", exact: true }).click();
      const card = page.getByTestId(`artifact-card-${state.artifactId}`);
      await card.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const frames = await waitFor(
        () => artifactFrames(page, `[data-testid="artifact-card-${state.artifactId}"] iframe`),
        "the page did not load in the chat card",
      );
      await card.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      await ctx.shot("before");
      // An agent's change shows without a reload.
      await tool("Artifact", {
        action: "publish",
        url: `open-artifacts://artifact/${state.artifactId}`,
        files: { "index.html": PAGE.replace("Friday", "Monday") },
      });
      await waitFor(
        async () =>
          (await frames.shell.childFrames()[0].locator("#a").innerText()).includes("Monday"),
        "the change did not reach the open card",
      );
      return "embedded and live";
    },
  },
  {
    id: "sidebar",
    label: "The Explorer lists it, pins it, and opens it in a tab",
    narrate: "The sidebar lists the workspace's artifacts. One click opens it in a tab.",
    async run(ctx) {
      const { page } = ctx;
      await page.getByText("1 artifact", { exact: true }).click();
      const row = page.getByTestId(`artifact-row-${state.artifactId}`);
      await row.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await row.getByRole("button", { name: "Pin" }).click();
      await waitFor(
        async () => (await listArtifacts())[0].pinned,
        "the pin did not reach the site",
      );
      await row.getByRole("button", { name: "Unpin" }).waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("list");
      await row.getByText(TITLE, { exact: true }).click();
      await page.getByTestId("artifact-frame").waitFor({ timeout: UI_TIMEOUT_MS });
      await waitFor(
        () => artifactFrames(page, '[data-testid="artifact-frame"]'),
        "the page did not load in the tab",
      );
      await ctx.shot("tab");
      return "listed, pinned, opened";
    },
  },
  {
    id: "comment",
    label: "A comment reaches the agent and the answer lands in the thread",
    narrate: "A question on the page goes to the agent that made it. Its answer comes back there.",
    async run(ctx) {
      const { page } = ctx;
      const { outer, shell, content } = await artifactFrames(
        page,
        '[data-testid="artifact-frame"]',
      );
      await outer.getByRole("button", { name: "Comments", exact: true }).click();
      await page.waitForTimeout(800);
      const box = await content.locator("#a").boundingBox();
      await page.mouse.click(box.x + 40, box.y + 8);
      const text = shell.locator("textarea").last();
      await text.waitFor({ timeout: UI_TIMEOUT_MS });
      await text.fill("Why not Thursday?");
      await text.press("Enter");
      const thread = await waitFor(async () => {
        const { threads } = await tool("ArtifactComments", {
          action: "read",
          url: `open-artifacts://artifact/${state.artifactId}`,
        });
        return threads[0]?.messages.length > 1 ? threads[0] : null;
      }, "the agent's answer did not reach the thread");
      ctx.expect(
        thread.messages[1].from === "agent" && thread.messages[1].text === ANSWER,
        `the thread says ${JSON.stringify(thread.messages)}`,
      );
      await page.waitForTimeout(800);
      await ctx.shot("after");
      return `"${thread.messages[1].text}"`;
    },
  },
  {
    id: "chat-row",
    label: "The chat shows one row for the comment, and the row opens the artifact there",
    narrate: "In the chat the comment is one quiet row. A click on it opens the artifact there.",
    async run(ctx) {
      const { page } = ctx;
      await page.locator('[data-testid^="workspace-tab-agent"]').first().click();
      const row = page.getByTestId("thread-stream-artifact");
      await row.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const says = (await row.innerText()).replace(/\s+/g, " ").trim();
      ctx.expect(says === `Answered on artifact ${TITLE}: Why not Thursday?`, `it says ${says}`);
      for (const text of ["Vaibhav wrote on an artifact", ANSWER]) {
        const count = await page.getByText(text).count();
        ctx.expect(count === 0, `the chat shows "${text}"`);
      }
      await row.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      await ctx.shot("row");
      await row.click();
      const tab = page.locator(`iframe[src*="/a/${state.artifactId}?comment="]`);
      await tab.waitFor({ timeout: UI_TIMEOUT_MS });
      const shell = await waitFor(
        async () => (await (await tab.elementHandle()).contentFrame()).childFrames()[0],
        "the artifact did not open",
      );
      await waitFor(
        () => shell.getByText("Why not Thursday?").isVisible(),
        "the comment is not open on the artifact",
      );
      await page.waitForTimeout(500);
      await ctx.shot("opened");
      return says;
    },
  },
  {
    id: "save-page",
    label: "A shown page becomes an artifact with one tap, once, and takes its newer version",
    narrate: "Any page an agent shows can be saved as an artifact with one tap.",
    async run(ctx) {
      const { page } = ctx;
      const costs = async () => (await listArtifacts()).filter(({ title }) => title === PAGE_TITLE);
      const read = async ({ id }) => {
        const url = `open-artifacts://artifact/${id}`;
        const file = await tool("Artifact", { action: "read", url, path: "index.html" });
        return JSON.stringify(file);
      };
      await page.locator('[data-testid^="workspace-tab-agent"]').first().click();
      const card = page.getByTestId("show-page-card").filter({ hasText: PAGE_TITLE });
      await card.first().scrollIntoViewIfNeeded();
      // The button is in the full-size view too.
      await card.first().getByTestId("show-page-full-size").click();
      await page.waitForFunction(
        () => document.querySelectorAll('[aria-label="Save as artifact"]').length > 1,
      );
      await page.waitForTimeout(500);
      await ctx.shot("full-size");
      await page.keyboard.press("Escape");
      await page.getByTestId("show-page-full-size").first().waitFor();
      await card.first().getByRole("button", { name: "Save as artifact" }).click();
      await card.first().getByRole("button", { name: "Open the saved artifact" }).waitFor();
      const [saved, ...others] = await costs();
      ctx.expect(saved && others.length === 0, "saving did not make exactly one artifact");
      ctx.expect(saved.maker?.agentId === state.agentId, "the saved page does not name its agent");
      ctx.expect(
        (await read(saved)).includes("Costs are 100."),
        "the saved page has other content",
      );
      await ctx.shot("saved");

      // The agent shows the page again with new numbers.
      await ctx.host().client.sendAgentMessage(state.agentId, "Update the costs");
      const update = page.getByRole("button", { name: "Update the saved artifact" });
      await update.waitFor({ timeout: UI_TIMEOUT_MS });
      await update.click();
      await update.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      ctx.expect((await costs()).length === 1, "updating made a second artifact");
      ctx.expect((await read(saved)).includes("Costs are 200."), "the artifact kept the old page");

      await card.last().getByRole("button", { name: "Open the saved artifact" }).click();
      const tab = page.locator(`iframe[title="${PAGE_TITLE}"][src$="${saved.id}"]`);
      await tab.waitFor({ timeout: UI_TIMEOUT_MS });
      const shell = await waitFor(
        async () => (await (await tab.elementHandle()).contentFrame()).childFrames()[0],
        "the saved page did not open",
      );
      await waitFor(
        async () => (await shell.childFrames()[0].locator("canvas").count()) > 0,
        "the chart did not draw in the artifact",
      );
      await ctx.shot("opened");
      // Inside the chat a page never scrolls by itself; as an artifact it has to.
      const box = await tab.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 400);
      await waitFor(
        () => shell.childFrames()[0].evaluate(() => window.scrollY > 0),
        "the saved page does not scroll",
      );
      return "saved once, updated, opened with its chart, scrolls";
    },
  },
  {
    id: "editor",
    label: "An editor opens in the tab, and one that is refused says so",
    narrate: "Editors open in Paseo too. If one cannot load, the tab says so.",
    async run(ctx) {
      const { page } = ctx;
      const board = await tool("Artifact", {
        action: "publish",
        title: "Board",
        type_url: "open-artifacts://type/whiteboard",
      });
      const id = board.url.split("/").at(-1);
      await fetch(`${state.origin}/paseo/artifacts/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answererId: state.agentId }),
      });
      const refuse = (route) => route.fulfill({ contentType: "text/html", body: "" });
      const tab = page.locator(`iframe[src$="${id}"]`);
      const siteFrame = async () => (await tab.elementHandle()).contentFrame();

      // The site refused or out of reach: Paseo says it.
      const address = `${state.origin}/a/${id}`;
      await page.route(address, refuse);
      const row = page.getByTestId(`artifact-row-${id}`);
      await row.getByText("Board", { exact: true }).click({ timeout: UI_TIMEOUT_MS });
      const failed = page.getByTestId("artifact-failed");
      await failed.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await failed.getByRole("button", { name: "Open in browser" }).waitFor();
      await ctx.shot("site-refused");
      await page.unroute(address);

      await failed.getByRole("button", { name: "Try again" }).click();
      await waitFor(async () => {
        const editor = (await siteFrame())?.childFrames()[0];
        return editor && (await editor.getByRole("button").count()) > 5;
      }, "the whiteboard's toolbar did not show");
      // Past the time after which Paseo would give up on it.
      await page.waitForTimeout(5_000);
      ctx.expect((await failed.count()) === 0, "a working tab says that it failed");
      await ctx.shot("board");

      // What an origin missing in the editor's frame-ancestors does: the site shows, its editor not.
      await page.route(/\/whiteboard\/v1\./, refuse);
      await (await siteFrame()).evaluate(() => window.location.reload());
      await waitFor(async () => {
        const site = await siteFrame();
        return site?.getByRole("button", { name: "Open in browser" }).isVisible();
      }, "the site left a refused editor blank");
      await ctx.shot("editor-refused");
      await page.unroute(/\/whiteboard\/v1\./);
      return "opens, and says when it cannot";
    },
  },
  {
    id: "phone",
    label: "At phone width the artifact is a line in the chat that opens it",
    narrate: "On a phone the chat shows one line, and a tap opens the artifact.",
    async run(ctx) {
      const { page } = ctx;
      await page.locator('[data-testid^="workspace-tab-agent"]').first().click();
      await page.setViewportSize({ width: 390, height: 844 });
      const card = page.getByTestId(`artifact-card-${state.artifactId}`).first();
      await card.scrollIntoViewIfNeeded({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(800);
      ctx.expect((await card.locator("iframe").count()) === 0, "the phone loads the live embed");
      await ctx.shot("line");
      await card.getByRole("button", { name: `Open ${TITLE}` }).click();
      const frame = page.locator(`iframe[src$="${state.artifactId}"]`).first();
      await frame.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await waitFor(
        async () => (await (await frame.elementHandle()).contentFrame()).childFrames().length > 0,
        "the artifact did not open at phone width",
      );
      await page.waitForTimeout(1500);
      await ctx.shot("open");
      return "one line, opened full width";
    },
  },
];
