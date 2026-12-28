import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnDaemonHost, waitForDaemonHealth } from "../lib/daemon.mjs";
import { isPidAlive } from "../lib/procs.mjs";
import { startFakeN8n } from "../fixtures/fake-n8n.mjs";

export const meta = {
  name: "agent-watches",
  tier: "fleet",
  hosts: 2,
  video: true,
  description:
    "fleet_watch sets a reminder in n8n with one call, from the host that talks to n8n and from " +
    "another one; the agent shows it in the sidebar and in its chat, with mail and webhook watches " +
    "and broken ones; Stop in the app, a change and a deletion in n8n show up; the hub wakes a " +
    "closed agent once, even when a run is repeated; n8n being down leaves a note.",
};

const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
// The hub host reads n8n every 30 s and its peers read the hub host every 20 s.
const SYNC_MS = 65_000;
const CLIENT_NAME = "agent-watches-check";
const TOKEN = randomBytes(24).toString("hex");

const serverRequire = createRequire(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/server/package.json"),
);
const importFromServer = (specifier) =>
  import(pathToFileURL(serverRequire.resolve(specifier)).href);

const state = { n8n: null, mcp: null, local: null, closed: null, peer: null, ids: {} };

async function waitFor(read, description, timeoutMs = SYNC_MS) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await read();
    if (last) return { value: last, seconds: Math.round((Date.now() - start) / 1000) };
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

const watchesOf = async (host, agent) =>
  (await host.client.fetchAgent({ agentId: agent.id }))?.agent.watches ?? null;

async function connectMcp(hub) {
  const { Client } = await importFromServer("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await importFromServer(
    "@modelcontextprotocol/sdk/client/streamableHttp.js",
  );
  state.mcp = new Client({ name: CLIENT_NAME, version: "1.0.0" });
  await state.mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${hub.httpUrl}/mcp/fleet`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }),
  );
}

async function callTool(name, args) {
  const result = await state.mcp.callTool({ name, arguments: args });
  const text = result.content?.map((block) => block.text ?? "").join(" ") ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  return result.structuredContent ?? JSON.parse(text.slice(text.indexOf("{")));
}

/** What an agent on `host` gets from its own fleet_watch. */
async function watchFrom(host, args) {
  const response = await host.client.missionControlToolsExecute({ name: "fleet_watch", args });
  if (!response.ok) throw new Error(response.error);
  return response.structuredContent;
}

const wake = (args) => state.mcp.callTool({ name: "fleet_send_prompt", arguments: args });

async function userMessages(host, agent, needle) {
  const { entries } = await host.client.fetchAgentTimeline(agent.id, {
    direction: "tail",
    limit: 200,
  });
  return entries.filter(({ item }) => item.type === "user_message" && item.text.includes(needle));
}

/** Restart the hub host's daemon, as a deploy does; its agents come back closed. */
async function restartHub(ctx) {
  const hub = ctx.host();
  const { pid } = JSON.parse(await fsp.readFile(path.join(hub.home, "paseo.pid"), "utf8"));
  process.kill(pid, "SIGTERM");
  await waitFor(() => !isPidAlive(pid), "the daemon to exit");
  spawnDaemonHost({
    hostName: "commander",
    homeDir: hub.home,
    port: hub.port,
    webUiDistDir: ctx.stack.webUiDistDir,
    password: ctx.password,
  });
  await waitForDaemonHealth({ homeDir: hub.home, expectedPort: hub.port, timeoutMs: 60_000 });
  const { value } = await waitFor(
    () => hub.client.fetchAgent({ agentId: state.closed.id }).catch(() => null),
    "the check's client to reconnect",
  );
  await connectMcp(hub);
  return value.agent.status;
}

/** Hover the sign in the chat, and wait until the card has faded in. */
async function openCard(page) {
  const inChat = page.getByTestId("composer-watches").first();
  await inChat.waitFor({ timeout: 20_000 });
  await page.mouse.move(700, 200);
  await page.waitForTimeout(400);
  await inChat.hover();
  await page.getByTestId("composer-watches-details").waitFor({ timeout: 5_000 });
  await page.waitForTimeout(400);
}

const mark = (agent) =>
  `[data-testid^="sidebar-agent-view-row-watches-"][data-testid$="-${agent.id}"]`;
const row = (agent) =>
  `[data-testid^="sidebar-agent-view-row-"][data-testid$="-${agent.id}"]:not([data-testid^="sidebar-agent-view-row-time-"]):not([data-testid^="sidebar-agent-view-row-watches-"])`;

export const steps = [
  {
    id: "setup",
    label: "Two hosts, one of which talks to n8n; three agents, one of them closed",
    narrate: "n8n holds a mail watch, a webhook watch and one that is switched off.",
    async run(ctx) {
      const hub = ctx.host("commander");
      const peer = ctx.host("peer-b");
      const n8n = await startFakeN8n();
      state.n8n = n8n;

      const create = async (host, title) => {
        const cwd = path.join(host.home, "projects", "watches");
        await fsp.mkdir(cwd, { recursive: true });
        const agent = await host.client.createAgent({
          provider: "mock",
          model: "ten-second-stream",
          cwd,
          title,
        });
        await host.client.sendMessage(agent.id, "Say something short.");
        return agent;
      };
      state.local = await create(hub, "Claims assistant");
      state.closed = await create(hub, "Sleeping agent");
      state.peer = await create(peer, "Agent on the other host");

      const now = new Date().toISOString();
      const target = {
        name: "Build agent message",
        type: "n8n-nodes-base.code",
        parameters: { jsCode: `const AGENT_ID = '${state.local.id}';` },
      };
      const send = {
        name: "Wake agent",
        type: "@n8n/n8n-nodes-langchain.mcpClient",
        parameters: { tool: { __rl: true, mode: "id", value: "paseo-fleet_send_prompt" } },
      };
      const trigger = (type, parameters = {}) => ({
        name: "Trigger",
        type: `n8n-nodes-base.${type}`,
        parameters,
      });
      const workflow = (id, name, nodes, active = true) => ({
        id,
        name,
        active,
        createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        nodes,
        settings: { timezone: "Asia/Kolkata" },
      });
      n8n.state.workflows = [
        workflow("TimeHub", "Agent reminder hub", [trigger("scheduleTrigger"), send]),
        workflow("MailHub", "Gmail watch hub", [trigger("scheduleTrigger"), send]),
        workflow("Shop", "[agent claims] WhatsApp reply from the repair shop", [
          trigger("webhook"),
          target,
          send,
        ]),
      ];
      n8n.state.tables.MailTable0000001 = [
        {
          id: 90,
          createdAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
          sub_id: "hdfc",
          agent_id: state.local.id,
          label: "mail from HDFC about the claim",
          instructions: "Read it",
          expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        },
      ];
      const keepHubsAlive = () => {
        for (const id of ["TimeHub", "MailHub"]) {
          n8n.state.runs[id] = { status: "success", startedAt: new Date().toISOString() };
        }
      };
      keepHubsAlive();
      setInterval(keepHubsAlive, 20_000).unref();
      n8n.state.runs.Shop = { status: "success", startedAt: now };

      const { hashSync } = (await importFromServer("bcryptjs")).default;
      const configPath = path.join(hub.home, "config.json");
      const config = JSON.parse(await fsp.readFile(configPath, "utf8"));
      config.daemon = config.daemon ?? {};
      config.daemon.mcp = {
        ...config.daemon.mcp,
        remoteClients: [{ name: CLIENT_NAME, tokenHash: hashSync(TOKEN, 4) }],
      };
      await fsp.writeFile(configPath, JSON.stringify(config, null, 2));
      await connectMcp(hub);

      const agentWatches = {
        hubHost: "commander",
        n8nUrl: n8n.url,
        apiKey: n8n.apiKey,
        timeTableId: "TimeTable0000001",
        timeHubWorkflowId: "TimeHub",
        mailTableId: "MailTable0000001",
        mailHubWorkflowId: "MailHub",
      };
      for (const host of [hub, peer]) {
        const answer = await host.client.missionControlConfigPatch({ agentWatches });
        ctx.expect(!JSON.stringify(answer).includes(n8n.apiKey), "no client gets the n8n key back");
      }
      const { value, seconds } = await waitFor(
        async () => ((await watchesOf(hub, state.local))?.items.length === 2 ? true : null),
        "the two watches that n8n already has",
      );
      ctx.expect(value, "mail and webhook watches are on the agent");
      return `both watches shown after ${seconds} s`;
    },
  },
  {
    id: "one-call",
    label:
      "One fleet_watch call sets a repeating reminder; an agent on the other host sets its own",
    narrate: "The same tool works on the host without n8n access.",
    async run(ctx) {
      const { watch } = await callTool("fleet_watch", {
        action: "create",
        agentId: state.local.id,
        prompt: "Check the visa status and tell Vaibhav if it changed.",
        label: "check the visa status",
        repeat: "daily 09:00",
      });
      state.ids.visa = watch.id;
      ctx.expect(watch.frequency === "Every day at 09:00", `frequency: ${watch.frequency}`);
      ctx.expect(watch.nextAt.endsWith("T03:30:00.000Z"), `09:00 in Kolkata: ${watch.nextAt}`);

      const missing = await callTool("fleet_watch", {
        action: "create",
        prompt: "x",
        inMinutes: 5,
      });
      ctx.expect(missing.error?.includes("PASEO_AGENT_ID"), `no agent named: ${missing.error}`);

      const peer = ctx.host("peer-b");
      const fromPeer = await watchFrom(peer, {
        action: "create",
        agentId: state.peer.id,
        prompt: "Look at the build.",
        inMinutes: 60,
      });
      ctx.expect(fromPeer.ok, `the peer's call: ${fromPeer.error}`);
      const shown = await watchesOf(peer, state.peer);
      ctx.expect(shown?.items[0]?.label === "Look at the build.", "the peer shows its own at once");
      return `${watch.id} next ${watch.nextAt}; peer ${fromPeer.watch.id}`;
    },
  },
  {
    id: "desktop",
    label: "The sidebar row and the chat show the sign; hovering lists what the agent waits for",
    narrate: "Next time, frequency, since when, last check and end, in plain words.",
    async run(ctx) {
      const page = ctx.page;
      await page.setViewportSize(DESKTOP);
      await page.goto(ctx.host().httpUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator('[data-testid="sidebar-view-toggle-agents"]').click();
      await page.waitForSelector(mark(state.local), { timeout: 20_000 });
      ctx.expect((await page.locator(mark(state.closed)).count()) === 0, "no sign without a watch");
      await page.locator(row(state.local)).hover();
      const card = page.getByTestId("sidebar-agent-hover-card").getByTestId("agent-watch-details");
      await card.waitFor({ timeout: 5_000 });
      const text = await card.innerText();
      for (const expected of [
        "check the visa status",
        "Every day at 09:00",
        "mail from HDFC about the claim",
        "Watching since",
        "last checked",
        "ends ",
        "WhatsApp reply from the repair shop",
      ]) {
        ctx.expect(text.includes(expected), `the card says "${expected}": ${text}`);
      }
      await ctx.shot("before");
      await page.locator(row(state.local)).click();
      await openCard(page);
      await ctx.shot("chat-desktop");
      return text.replaceAll("\n", " | ");
    },
  },
  {
    id: "change",
    label: "A change moves the next time, on the agent and in n8n",
    narrate: "fleet_watch change.",
    async run(ctx) {
      const { watch } = await callTool("fleet_watch", {
        action: "change",
        watchId: state.ids.visa,
        repeat: "mon,thu 18:30",
        label: "check the visa portal",
      });
      ctx.expect(watch.frequency === "Every Monday and Thursday at 18:30", watch.frequency);
      const text = await waitFor(async () => {
        const value = await ctx.page.getByTestId("composer-watches-details").innerText();
        return value.includes("check the visa portal") ? value : null;
      }, "the open card to follow the change");
      const saved = state.n8n.state.tables.TimeTable0000001.find(
        ({ watch_id }) => `time:${watch_id}` === state.ids.visa,
      );
      ctx.expect(saved.cron === "30 18 * * 1,4", `n8n has ${saved.cron}`);
      return `card updated after ${text.seconds} s`;
    },
  },
  {
    id: "stop-in-app",
    label: "Stop in the app removes the reminder from n8n",
    narrate: "Stop, then confirm.",
    async run(ctx) {
      const page = ctx.page;
      page.once("dialog", (dialog) => void dialog.accept());
      await openCard(page);
      const stop = page
        .getByTestId("composer-watches-details")
        .getByTestId(`agent-watch-stop-${state.ids.visa}`);
      // As a hand does it: the card has to survive the way from the sign to the button.
      const box = await stop.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 25 });
      await stop.click();
      const { seconds } = await waitFor(
        async () =>
          !state.n8n.state.tables.TimeTable0000001.some(
            ({ watch_id }) => `time:${watch_id}` === state.ids.visa,
          ),
        "the row to leave n8n",
        10_000,
      );
      await waitFor(
        async () => (await watchesOf(ctx.host(), state.local)).items.length === 2,
        "the agent to show the two watches that are left",
        5_000,
      );
      return `gone from n8n after ${seconds} s`;
    },
  },
  {
    id: "changed-in-n8n",
    label: "Switched off and deleted in n8n shows up within a minute",
    narrate: "The switched-off watch turns red; the deleted mail watch disappears.",
    async run(ctx) {
      const { state: n8n } = state.n8n;
      n8n.workflows.find(({ id }) => id === "Shop").active = false;
      n8n.tables.MailTable0000001 = [];
      const { value, seconds } = await waitFor(async () => {
        const watches = await watchesOf(ctx.host(), state.local);
        return watches?.items.length === 1 && watches.items[0].problem ? watches : null;
      }, "the change made in n8n");
      ctx.expect(value.items[0].problem === "Switched off in n8n", value.items[0].problem);
      const page = ctx.page;
      await openCard(page);
      await page.getByTestId("agent-watch-problem-flow:Shop").first().waitFor({ timeout: 10_000 });
      await ctx.shot("broken-desktop");
      return `shown after ${seconds} s`;
    },
  },
  {
    id: "wakes-closed-agent-once",
    label:
      "A due one-off wakes a closed agent once, though n8n repeats the run, and removes itself",
    narrate: "The first run is cut off before n8n saves it, so the next minute sends it again.",
    async run(ctx) {
      const hub = ctx.host();
      await waitFor(
        async () =>
          (await hub.client.fetchAgent({ agentId: state.closed.id })).agent.status === "idle",
        "the first turn to end",
      );
      const before = await restartHub(ctx);
      ctx.expect(before === "closed", `the agent is closed: ${before}`);
      const { watch } = await callTool("fleet_watch", {
        action: "create",
        agentId: state.closed.id,
        prompt: "Water the plants.",
        label: "water the plants",
        inMinutes: 1,
      });
      const early = await state.n8n.tick(wake);
      ctx.expect(early.due.length === 0, "nothing is due yet");
      // Make it due now instead of waiting the minute.
      const saved = state.n8n.state.tables.TimeTable0000001.find(
        ({ watch_id }) => `time:${watch_id}` === watch.id,
      );
      saved.next_at = new Date(Date.now() - 1_000).toISOString();

      const [first, twin] = await Promise.all([
        state.n8n.tick(wake, { crash: true }),
        state.n8n.tick(wake, { crash: true }),
      ]);
      ctx.expect(first.due.length === 1 && twin.due.length === 1, "both runs found it due");
      const again = await state.n8n.tick(wake);
      ctx.expect(again.next[0]?.action === "delete", JSON.stringify(again.next));
      const { value: messages } = await waitFor(async () => {
        const found = await userMessages(hub, state.closed, "Water the plants.");
        return found.length > 0 ? found : null;
      }, "the prompt in the closed agent's chat");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const all = await userMessages(hub, state.closed, "Water the plants.");
      ctx.expect(all.length === 1, `one prompt after three runs, got ${all.length}`);
      ctx.expect(
        !state.n8n.state.tables.TimeTable0000001.some(
          ({ watch_id }) => `time:${watch_id}` === watch.id,
        ),
        "the one-off removed itself",
      );
      const { seconds } = await waitFor(
        async () => (await watchesOf(hub, state.closed)) === null,
        "the sign to disappear",
      );
      return `was ${before}; woken with "${messages[0].item.text.split("\n")[0]}"; sign gone after ${seconds} s`;
    },
  },
  {
    id: "failing-wake",
    label: "A wake-up that fails is kept, retried and shown as broken; then it gets through",
    narrate: "A repeating reminder for the agent on the other host.",
    async run(ctx) {
      const hub = ctx.host();
      const peer = ctx.host("peer-b");
      const created = await callTool("fleet_watch", {
        action: "create",
        agentId: state.peer.id,
        prompt: "Read the news.",
        label: "read the news",
        repeat: "daily 08:00",
      });
      const saved = state.n8n.state.tables.TimeTable0000001.find(
        ({ watch_id }) => `time:${watch_id}` === created.watch.id,
      );
      const due = new Date(Date.now() - 1_000).toISOString();
      saved.next_at = due;
      const refuse = async () => ({
        isError: true,
        content: [{ type: "text", text: 'Host "macbook" is unreachable' }],
      });
      for (let run = 0; run < 3; run += 1) await state.n8n.tick(refuse);
      ctx.expect(saved.next_at === due && saved.attempts === 3, JSON.stringify(saved));
      const { value, seconds } = await waitFor(async () => {
        const items = (await watchesOf(peer, state.peer))?.items ?? [];
        return items.find((watch) => watch.id === created.watch.id && watch.problem) ?? null;
      }, "the broken reminder on the other host");
      ctx.expect(value.problem.includes('Host "macbook" is unreachable'), value.problem);

      const { next } = await state.n8n.tick(wake);
      ctx.expect(next[0].attempts === 0 && next[0].next_at > due, JSON.stringify(next));
      await waitFor(
        async () => (await userMessages(peer, state.peer, "Read the news.")).length === 1,
        "the prompt on the other host",
      );
      const list = await callTool("fleet_watch", { action: "list", agentId: state.peer.id });
      ctx.expect(hub && list.watches.length === 2, `list: ${list.watches.length}`);
      return `"${value.problem}" shown after ${seconds} s; next ${next[0].next_at}`;
    },
  },
  {
    id: "phone",
    label: "On a phone, a tap on the sign opens the list with Stop",
    narrate: "Phone width: in the chat and in the agent list.",
    async run(ctx) {
      state.n8n.state.workflows.find(({ id }) => id === "Shop").active = true;
      await callTool("fleet_watch", {
        action: "create",
        agentId: state.local.id,
        prompt: "Call the bank about the claim.",
        label: "call the bank about the claim",
        at: "18:00",
      });
      const page = ctx.page;
      await page.setViewportSize(PHONE);
      await page.reload({ waitUntil: "domcontentloaded" });
      const inChat = page.getByTestId("composer-watches").first();
      await inChat.waitFor({ timeout: 20_000 });
      await ctx.shot("chat-phone");
      await inChat.click();
      const details = page.getByTestId("agent-watch-details").last();
      await details.waitFor({ timeout: 10_000 });
      await page.waitForTimeout(600);
      const text = await details.innerText();
      ctx.expect(text.includes("call the bank about the claim") && text.includes("once"), text);
      await ctx.shot("sheet-phone");
      // The same from the agent list, where a tap on the sign must not open the chat.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("menu-button").first().click({ timeout: 20_000 });
      const inList = page.locator(mark(state.local));
      await inList.waitFor({ timeout: 10_000 });
      await page.waitForTimeout(600);
      await ctx.shot("list-phone");
      await inList.click();
      await page.getByTestId("agent-watch-details").last().waitFor({ timeout: 10_000 });
      return text.replaceAll("\n", " | ");
    },
  },
  {
    id: "n8n-down",
    label: "With n8n down, the last state stays with a note, and a reminder is refused loudly",
    narrate: "Nothing disappears, and nothing pretends to be saved.",
    async run(ctx) {
      await state.n8n.stop();
      const refused = await callTool("fleet_watch", {
        action: "create",
        agentId: state.local.id,
        prompt: "x",
        inMinutes: 5,
      });
      ctx.expect(
        refused.ok === false && refused.error.startsWith("n8n cannot be reached"),
        `create says why it failed: ${refused.error}`,
      );
      const { value, seconds } = await waitFor(
        async () => {
          const watches = await watchesOf(ctx.host(), state.local);
          return watches?.staleSince ? watches : null;
        },
        "the note",
        130_000,
      );
      ctx.expect(value.items.length > 0, "the watches are still there");
      await ctx.page.getByTestId("agent-watch-stale").last().waitFor({ timeout: 10_000 });
      await ctx.shot("after");
      await state.n8n.start();
      await waitFor(
        async () => (await watchesOf(ctx.host(), state.local))?.staleSince === null,
        "the note to go away",
      );
      await state.mcp.close();
      await state.n8n.stop();
      return `note after ${seconds} s; create said: ${refused.error}`;
    },
  },
];
