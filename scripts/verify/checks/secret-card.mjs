import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { declineArtifactsPlugin } from "../lib/artifacts-plugin.mjs";
import { getWorktreeRoot } from "../lib/paths.mjs";

const execFileAsync = promisify(execFile);

export const meta = {
  name: "secret-card",
  tier: "ui",
  hosts: 2,
  video: true,
  description:
    "The user asks a real omp agent for a made-up login. The agent pipes it to `paseo secret show`, a masked card appears in its chat, and the user reveals and copies the password. Dismissal from a second client, revoking, expiry, a daemon restart and an agent on a peer host reached through the first daemon all behave. The password is absent from process arguments, the browser's frames, the timelines, the omp transcript, both daemon logs and both Paseo homes.",
};

const UI_TIMEOUT_MS = 45_000;
const AGENT_TIMEOUT_MS = 300_000;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 720 };

const state = {
  /** The part of the made-up password the scans look for. */
  core: null,
  password: null,
  username: null,
  /** Outside every scanned directory: this is the source the agent reads from. */
  vaultDir: null,
  vault: null,
  dir: null,
  workspaceId: null,
  agentId: null,
  ref: null,
  /** Text of every WebSocket frame any page of this check saw. */
  frames: [],
  argvLeaks: [],
  failures: [],
};

function observe(ctx, condition, message) {
  if (condition) return true;
  state.failures.push(message);
  ctx.log(`✗ ${message}`);
  return false;
}

/** The value as it is, and base64 of it at each of the three byte alignments. */
function needles() {
  const encoded = [0, 1, 2].map((offset) => {
    const base64 = Buffer.concat([Buffer.alloc(offset), Buffer.from(state.core)]).toString(
      "base64",
    );
    // The first and last groups also encode the neighbouring bytes.
    return base64.slice(4, -4);
  });
  return [state.core, ...encoded];
}

function leaks(text) {
  return needles().some((needle) => text.includes(needle));
}

/** Every regular file under `root` that holds one of the byte strings. */
async function filesContaining(root, texts) {
  const hits = [];
  const wanted = texts.map((text) => Buffer.from(text));
  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const content = await fsp.readFile(full).catch(() => null);
        if (content && wanted.some((bytes) => content.includes(bytes))) hits.push(full);
      }
    }
  }
  await walk(root);
  return hits;
}

/** Looks at every process's arguments until `stop` is called. */
function watchProcessArguments() {
  const timer = setInterval(() => {
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (leaks(argv)) state.argvLeaks.push(argv.replaceAll("\0", " ").slice(0, 80));
      } catch {
        // The process ended.
      }
    }
  }, 25);
  return () => clearInterval(timer);
}

function recordFrames(page) {
  const keep = (frame) =>
    state.frames.push(
      typeof frame.payload === "string" ? frame.payload : frame.payload.toString("latin1"),
    );
  page.on("websocket", (socket) => {
    socket.on("framesent", keep);
    socket.on("framereceived", keep);
  });
}

function paseoCli() {
  return path.join(getWorktreeRoot(), "packages/cli/bin/paseo");
}

function cli(host, args, input) {
  const child = execFileAsync(process.execPath, [paseoCli(), ...args, "--json"], {
    env: { ...process.env, PASEO_HOME: host.home, PASEO_AGENT_ID: "" },
  });
  child.child.stdin.end(input ?? "");
  return child.then(({ stdout }) => JSON.parse(stdout));
}

/** What `the-command | paseo secret show` does, for the parts that need no model. */
function showFromCli(host, agentId, title, extra = []) {
  return cli(
    host,
    ["secret", "show", "--title", title, "--field", "Password=-", "--agent", agentId, ...extra],
    `${state.password}\n`,
  );
}

function agentUrl(origin, serverId, workspaceId, agentId) {
  return `${origin}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspaceId)}?open=agent:${encodeURIComponent(agentId)}`;
}

function cardIn(page, title) {
  return page.getByTestId("secret-card").filter({ hasText: title });
}

/**
 * The first browser's hosts, for another browser to sign in to. The app sends a password once and
 * forgets it when the host has admitted the device, so another device needs it again.
 */
async function hostsForAnotherBrowser(ctx) {
  const saved = await ctx.page.evaluate(() => localStorage.getItem("@paseo:daemon-registry"));
  const hosts = JSON.parse(saved);
  if (ctx.password) for (const host of hosts) host.password = ctx.password;
  return hosts;
}

async function openChat(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS });
}

async function liveCard(page, title) {
  const card = cardIn(page, title);
  await card.getByTestId("secret-card-remaining").waitFor({ timeout: UI_TIMEOUT_MS });
  await card.scrollIntoViewIfNeeded();
  return card;
}

async function endedText(page, title) {
  const ended = cardIn(page, title).getByTestId("secret-card-ended");
  await ended.waitFor({ timeout: UI_TIMEOUT_MS });
  return ended.innerText();
}

async function createMockAgent(ctx, hostName, name) {
  const host = ctx.host(hostName);
  const dir = path.join(host.home, "projects", `${name}-${ctx.stack.runId}`);
  await fsp.mkdir(dir, { recursive: true });
  const workspaceId = (
    await host.client.createWorkspace({ source: { kind: "directory", path: dir } })
  ).workspace.id;
  const agent = await host.client.createAgent({
    provider: "mock",
    cwd: dir,
    workspaceId,
    title: `Secret card on ${hostName}`,
  });
  return { workspaceId, agentId: agent.id };
}

export const steps = [
  {
    id: "setup",
    label: "Create a made-up vault, a workspace and a real omp agent",
    narrate: "A real omp agent starts in a fresh workspace, beside a made-up password vault.",
    async run(ctx) {
      const host = ctx.host();
      state.core = crypto.randomBytes(12).toString("hex");
      state.password = `Made-up ü"'$ ${state.core}`;
      state.username = `octocat-${crypto.randomBytes(3).toString("hex")}`;
      state.vaultDir = path.join(ctx.stack.runDir, "demo-vault");
      await fsp.mkdir(state.vaultDir, { recursive: true });
      await fsp.writeFile(path.join(state.vaultDir, "username"), `${state.username}\n`);
      await fsp.writeFile(path.join(state.vaultDir, "password"), `${state.password}\n`);
      state.vault = path.join(state.vaultDir, "demo-vault");
      await fsp.writeFile(
        state.vault,
        '#!/bin/sh\n# demo-vault get github username|password: prints the value.\ncat "$(dirname "$0")/$3"\n',
        { mode: 0o755 },
      );
      state.dir = path.join(host.home, "projects", `secret-card-${ctx.stack.runId}`);
      await fsp.mkdir(state.dir, { recursive: true });
      state.workspaceId = (
        await host.client.createWorkspace({ source: { kind: "directory", path: state.dir } })
      ).workspace.id;
      const model = (ctx.stack.commanderModel ?? "").replace(/^omp\//, "");
      const agent = await host.client.createAgent({
        provider: "omp",
        model,
        cwd: state.dir,
        workspaceId: state.workspaceId,
        title: "Secret card check",
      });
      state.agentId = agent.id;
      return `agent ${state.agentId} (${model})`;
    },
  },
  {
    id: "agent-shows",
    label: "Asked for a login, the agent puts it on a card without reading it",
    narrate: "We ask the agent for our GitHub login. It pipes the login to a card in this chat.",
    async run(ctx) {
      const { client } = ctx.host();
      const stopWatching = watchProcessArguments();
      try {
        // Nothing here names the card: the tool description has to be enough. The CLI path is
        // given because the agent's shell finds the installed `paseo`, not this worktree's.
        await client.sendAgentMessage(
          state.agentId,
          `What is my GitHub login? I want to see the username and the password here in the chat. Both are in my vault: \`${state.vault} get github username\` and \`${state.vault} get github password\` print them to stdout. The paseo CLI here is ${paseoCli()}.`,
        );
        const finished = await client.waitForFinish(state.agentId, AGENT_TIMEOUT_MS);
        ctx.expect(finished.status === "idle", `turn ended ${finished.status}`);
      } finally {
        stopWatching();
      }
      const timeline = await client.fetchAgentTimeline(state.agentId, { limit: 200 });
      const card = timeline.entries
        .map((entry) => entry.item)
        .find((item) => item.type === "tool_call" && item.name === "secret_card");
      ctx.expect(Boolean(card), "no secret card in the timeline");
      state.ref = card.detail.input.ref;
      state.title = card.detail.input.title;
      ctx.expect(card.detail.input.fields.length === 2, `fields ${card.detail.input.fields}`);
      observe(ctx, state.argvLeaks.length === 0, `password in arguments of: ${state.argvLeaks}`);
      const how = timeline.entries.some((entry) => entry.item.name === "show_secret")
        ? "show_secret"
        : "paseo secret show";
      return `${how}: card ${state.ref} "${state.title}" with ${card.detail.input.fields.join(", ")}`;
    },
  },
  {
    id: "masked",
    label: "The chat shows a masked card with a countdown",
    narrate: "The card shows the field names, a countdown, and no values.",
    async run(ctx) {
      const { page } = ctx;
      const host = ctx.host();
      recordFrames(page);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.setViewportSize(DESKTOP);
      await openChat(page, agentUrl(host.httpUrl, host.serverId, state.workspaceId, state.agentId));
      const card = await liveCard(page, state.title);
      await ctx.shot("before");
      ctx.expect(!leaks(await page.content()), "the page holds the password before Reveal");
      return `remaining: ${await card.getByTestId("secret-card-remaining").innerText()}`;
    },
  },
  {
    id: "reveal-copy",
    label: "Reveal shows the password, Copy puts it on the clipboard",
    narrate: "Reveal shows the password. Copy puts it on the clipboard.",
    async run(ctx) {
      const { page } = ctx;
      const card = await liveCard(page, state.title);
      await card.getByTestId("secret-card-reveal-1").click();
      const value = card.getByTestId("secret-card-value-1");
      await page.waitForFunction(
        ([element, core]) => element.textContent.includes(core),
        [await value.elementHandle(), state.core],
        { timeout: UI_TIMEOUT_MS },
      );
      ctx.expect((await value.textContent()) === state.password, "the shown value differs");
      await ctx.shot("revealed");
      await card.getByTestId("secret-card-reveal-1").click();
      ctx.expect(!leaks(await page.content()), "the page holds the password after Hide");

      await card.getByTestId("secret-card-copy-1").click();
      await card.getByText("Copied", { exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      ctx.expect(copied === state.password, "the clipboard holds another value");
      await card.getByTestId("secret-card-copy-0").click();
      await page.waitForFunction(
        async (username) => (await navigator.clipboard.readText()) === username,
        state.username,
      );
      const stored = await page.evaluate(async () => {
        const databases = await indexedDB.databases();
        return JSON.stringify([
          Object.entries(localStorage),
          Object.entries(sessionStorage),
          databases.map((database) => database.name),
        ]);
      });
      observe(ctx, !leaks(stored), "password in the browser's storage");
      return "revealed, hidden, copied password and username";
    },
  },
  {
    id: "second-client",
    label: "A second client sees the reads and dismisses the card for both",
    narrate: "A second browser sees who viewed the secret, then dismisses it for everyone.",
    async run(ctx) {
      const { page } = ctx;
      const knownHosts = await hostsForAnotherBrowser(ctx);
      const registry = JSON.stringify(knownHosts);
      const other = await page.context().browser().newContext({ viewport: PHONE });
      try {
        await declineArtifactsPlugin(
          other,
          knownHosts.map((host) => host.serverId),
        );
        await other.addInitScript((hosts) => {
          localStorage.setItem("@paseo:e2e", "1");
          localStorage.setItem("@paseo:daemon-registry", hosts);
        }, registry);
        const phone = await other.newPage();
        recordFrames(phone);
        await openChat(phone, page.url());
        const card = await liveCard(phone, state.title);
        const access = await card.getByTestId("secret-card-access").innerText();
        ctx.expect(access.includes("3"), `three reads expected: ${access}`);
        await card.getByTestId("secret-card-reveal-1").click();
        await card.getByText(state.core).waitFor({ timeout: UI_TIMEOUT_MS });
        await phone.screenshot({ path: path.join(ctx.stack.proofDir, "phone.png") });
        await card.getByTestId("secret-card-dismiss").click();
        const [here, there] = [
          await endedText(phone, state.title),
          await endedText(page, state.title),
        ];
        ctx.expect(here === there, `clients disagree: ${here} / ${there}`);
        ctx.expect(!leaks(await phone.content()), "the dismissed card still holds the password");
        await ctx.shot("dismissed");
        return `${access}; then: ${there}`;
      } finally {
        await other.close();
      }
    },
  },
  {
    id: "not-the-app",
    label: "A client that is not the app cannot read a value, and can revoke it",
    narrate: "The command line cannot read a value back. It can revoke the card.",
    async run(ctx) {
      const host = ctx.host();
      const title = "Revoked login";
      const shown = await showFromCli(host, state.agentId, title);
      ctx.expect(!leaks(JSON.stringify(shown)), "the command printed the password");
      const reply = await host.client.secretCardRequest("secret_card.reveal.request", {
        ref: shown.ref,
        fieldIndex: 0,
        publicKey: Buffer.alloc(32, 9).toString("base64"),
      });
      ctx.expect(reply.sealed === null, "a CLI client got the value");
      await liveCard(ctx.page, title);
      await cli(host, ["secret", "revoke", shown.ref]);
      return `${reply.error}; then: ${await endedText(ctx.page, title)}`;
    },
  },
  {
    id: "expiry",
    label: "A revealed value leaves the screen when the card expires",
    narrate: "When the time is up, the card deletes the value, even if it was on screen.",
    async run(ctx) {
      const { page } = ctx;
      const title = "Short-lived login";
      await showFromCli(ctx.host(), state.agentId, title, ["--ttl", "30s"]);
      const card = await liveCard(page, title);
      await card.getByTestId("secret-card-reveal-0").click();
      await card.getByText(state.core).waitFor({ timeout: UI_TIMEOUT_MS });
      const text = await endedText(page, title);
      ctx.expect(!leaks(await page.content()), "the expired card still holds the password");
      return text;
    },
  },
  {
    id: "restart",
    label: "After a daemon restart the secret is gone",
    narrate: "After the daemon restarts, the card says the secret is gone.",
    async run(ctx) {
      const host = ctx.host();
      const title = "Login before restart";
      await showFromCli(host, state.agentId, title);
      await liveCard(ctx.page, title);
      await execFileAsync(process.execPath, [paseoCli(), "daemon", "restart"], {
        env: { ...process.env, PASEO_HOME: host.home },
        timeout: 120_000,
      });
      const text = await endedText(ctx.page, title);
      await ctx.shot("restarted");
      return text;
    },
  },
  {
    id: "peer",
    label: "A card of an agent on a peer host works through the first daemon",
    narrate: "An agent on another host shows a secret. We open it through the first daemon.",
    async run(ctx) {
      const { page } = ctx;
      const [origin, peer] = [ctx.host("commander"), ctx.host("peer-b")];
      const title = "Peer login";
      const agent = await createMockAgent(ctx, "peer-b", "secret-card-peer");
      await showFromCli(peer, agent.agentId, title);
      const credentials = ctx.password ? `?password=${encodeURIComponent(ctx.password)}` : "";
      await cli(origin, ["host", "add", `tcp://127.0.0.1:${peer.port}${credentials}`]);

      // This browser knows the first host only, so the peer is reached through it.
      const originOnly = JSON.stringify(
        (await hostsForAnotherBrowser(ctx)).filter((entry) => entry.serverId === origin.serverId),
      );
      const other = await page.context().browser().newContext({ viewport: DESKTOP });
      try {
        await declineArtifactsPlugin(other, [origin.serverId, peer.serverId]);
        await other.addInitScript((hosts) => {
          localStorage.setItem("@paseo:e2e", "1");
          if (!localStorage.getItem("@paseo:daemon-registry"))
            localStorage.setItem("@paseo:daemon-registry", hosts);
        }, originOnly);
        const view = await other.newPage();
        recordFrames(view);
        const sockets = new Set();
        view.on("websocket", (socket) => sockets.add(new URL(socket.url()).port));
        // The first host tells the browser about the hosts it can reach.
        await openChat(view, origin.httpUrl);
        await view.waitForFunction(
          (serverId) => localStorage.getItem("@paseo:daemon-registry")?.includes(serverId),
          peer.serverId,
          { timeout: UI_TIMEOUT_MS },
        );
        await openChat(
          view,
          agentUrl(origin.httpUrl, peer.serverId, agent.workspaceId, agent.agentId),
        );
        const card = await liveCard(view, title);
        await card.getByTestId("secret-card-reveal-0").click();
        await card.getByText(state.core).waitFor({ timeout: UI_TIMEOUT_MS });
        await view.screenshot({ path: path.join(ctx.stack.proofDir, "peer.png") });
        ctx.expect(!sockets.has(String(peer.port)), "the browser reached the peer directly");
      } finally {
        await other.close();
      }
      return `revealed through ${origin.name}; browser sockets to it only`;
    },
  },
  {
    id: "no-leak",
    label: "The password is in no frame, transcript, log or file",
    narrate:
      "The password is nowhere else: not in the network frames, the agent's transcript, the logs, or on disk.",
    async run(ctx) {
      const hosts = [ctx.host("commander"), ctx.host("peer-b")];
      observe(
        ctx,
        state.frames.some((frame) => frame.includes("secret_card.reveal")),
        "no frames",
      );
      observe(ctx, !state.frames.some(leaks), "password in a browser WebSocket frame");

      const roots = hosts.map((host) => host.home);
      const sessions = path.join(os.homedir(), ".omp", "agent", "sessions");
      const own = (await fsp.readdir(sessions).catch(() => [])).filter((name) =>
        name.includes(path.basename(state.dir)),
      );
      observe(ctx, own.length > 0, "no omp session directory for the agent");
      roots.push(...own.map((name) => path.join(sessions, name)));

      let holdingTitle = 0;
      for (const root of roots) {
        const found = await filesContaining(root, needles());
        observe(ctx, found.length === 0, `password in ${found.join(", ")}`);
        // The same scan must find what is allowed to be there, or it proves nothing.
        holdingTitle += (await filesContaining(root, [state.ref])).length;
      }
      observe(ctx, holdingTitle > 0, "the scan did not even find the card's ref");
      const logBytes = hosts.reduce((sum, host) => sum + fs.statSync(host.logFile).size, 0);
      return `${state.frames.length} frames, ${roots.length} directories (ref in ${holdingTitle} files), ${logBytes}B of ${process.env.PASEO_VERIFY_LOG_LEVEL || "info"} logs`;
    },
  },
  {
    id: "verdict",
    label: "Every expectation held",
    narrate: "The secret card passes every expectation.",
    async run(ctx) {
      await fsp.rm(state.vaultDir, { recursive: true, force: true });
      await ctx.shot("after");
      ctx.expect(state.failures.length === 0, state.failures.join("; "));
      return "no failures";
    },
  },
];
