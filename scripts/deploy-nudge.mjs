#!/usr/bin/env node
/**
 * Deploy self-wake nudge (client-based).
 *
 * The detached deploy restart (scripts/deploy.sh) kills in-flight agent
 * provider processes along with the daemon. The daemon respawns an agent's
 * provider process on demand when a message is delivered to it, so the agents
 * that were running before the restart can be brought back without a human:
 * the orchestrating agent just needs a nudge to re-check its task state.
 *
 * This script has two modes, meant to bracket a daemon restart:
 *
 *   --snapshot <file>   connect to the local daemon and write every agent with
 *                       status "running" as
 *                       [{ "id", "title", "runningSubagents": [{ "id", "title" }] }]
 *                       to <file>. Run BEFORE stopping the daemon.
 *   --nudge <file>      read the snapshot and send each agent one message
 *                       (default: resume prompt, naming interrupted subagents).
 *                       Run AFTER the daemon is healthy again. An agent that is
 *                       already working again gets none. A message whose agent
 *                       does not start is taken back and tried again, so none
 *                       stays in an agent's queue. Per-agent errors are logged,
 *                       never fatal; the process always exits 0.
 *
 * Usage:
 *   node scripts/deploy-nudge.mjs --snapshot <file> [--host HOST] [--password PW]
 *   node scripts/deploy-nudge.mjs --nudge <file> [--message <text>] [--host HOST] [--password PW]
 *
 * Env:
 *   PASEO_NUDGE_URL       daemon endpoint (default 127.0.0.1:6767)
 *   PASEO_NUDGE_PASSWORD  daemon password (default $PASEO_PASSWORD)
 *
 * Timeouts are bounded (10s connect); any connect/send failure is logged and
 * the script exits 0 so a nudge problem can NEVER fail a deploy.
 */

import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

// Advertise a real client version so the daemon does not treat this CLI as a
// legacy client (which hides non-legacy providers and returns zero agents).
// Resolved through the package (not a repo-relative path) so the script also
// runs from a packaged runtime (scripts/deploy/package-runtime.mjs).
function clientPackageVersion() {
  let dir = path.dirname(fileURLToPath(import.meta.resolve("@getpaseo/client")));
  while (dir !== path.dirname(dir)) {
    const file = path.join(dir, "package.json");
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      if (pkg.name === "@getpaseo/client") return pkg.version;
    }
    dir = path.dirname(dir);
  }
  throw new Error("cannot find @getpaseo/client/package.json");
}
const CLIENT_APP_VERSION = clientPackageVersion();

const DEFAULT_HOST = "127.0.0.1:6767";
const CONNECT_TIMEOUT_MS = 10_000;

const NUDGE_ATTEMPTS = 3;
// Longer than a provider's own start limit (20 s for OMP) plus loading the chat.
const START_TIMEOUT_MS = 60_000;
const START_POLL_MS = 1_000;

// Default resume prompt: tells a resurrected agent why it is being woken and
// to re-verify (not assume) any mid-flight verification work.
const DEFAULT_MESSAGE =
  "Deploy finished; the daemon restarted and you were resurrected. " +
  "Your last command may not have finished: check what it did before you repeat it. " +
  "Re-check your task state and continue — if you were mid-verification, " +
  "re-verify instead of assuming.";

function parseArgs(argv) {
  const args = { host: DEFAULT_HOST, message: DEFAULT_MESSAGE };
  let mode = null;
  for (let i = 2; i < argv.length; i += 1) {
    const part = argv[i];
    if (part === "--snapshot" || part === "--nudge") {
      if (mode) {
        console.error("deploy-nudge: pass exactly one of --snapshot or --nudge");
        process.exit(2);
      }
      mode = part.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        console.error(`deploy-nudge: --${mode} requires a file path`);
        process.exit(2);
      }
      args[mode] = next;
      i += 1;
      continue;
    }
    if (part === "--host" || part === "--password" || part === "--message") {
      const key = part.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        console.error(`deploy-nudge: --${key} requires a value`);
        process.exit(2);
      }
      args[key] = next;
      i += 1;
      continue;
    }
    console.error(`deploy-nudge: unknown option: ${part}`);
    process.exit(2);
  }
  if (!mode) {
    console.error("deploy-nudge: pass --snapshot <file> or --nudge <file>");
    process.exit(2);
  }
  return args;
}

function createClient(host, password) {
  const url = /^wss?:\/\//.test(host) ? host : `ws://${host}/ws`;
  return new DaemonClient({
    url,
    clientId: `deploy-nudge-${process.pid}`,
    clientType: "cli",
    appVersion: CLIENT_APP_VERSION,
    password,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    webSocketFactory: (targetUrl, options) =>
      new WebSocket(targetUrl, options?.protocols, { headers: options?.headers }),
    reconnect: { enabled: false },
  });
}

// Connect with a bounded timeout. On any failure log and exit 0 — the nudge
// must never fail a deploy (a dead daemon mid-restart is expected here).
async function connectOrSkip(host, password, label) {
  const client = createClient(host, password);
  try {
    await client.connect();
    return client;
  } catch (error) {
    console.log(
      `${label} skipped: cannot connect to daemon at ${host}: ${error?.message ?? error}`,
    );
    return null;
  }
}

async function runSnapshot(client, file, label) {
  let payload;
  try {
    payload = await client.fetchAgents({});
  } catch (error) {
    console.log(`${label} snapshot skipped: list agents failed: ${error?.message ?? error}`);
    return;
  }
  const running = [];
  for (const entry of payload?.entries ?? []) {
    const agent = entry?.agent;
    if (!agent || agent.status !== "running" || typeof agent.id !== "string") continue;
    let runningSubagents = [];
    if (typeof client.listProviderSubagents === "function") {
      try {
        const listed = await client.listProviderSubagents(agent.id);
        runningSubagents = (listed?.subagents ?? [])
          .filter((subagent) => subagent && subagent.status === "running")
          .map((subagent) => ({
            id: subagent.id,
            title: subagent.title ?? null,
          }));
      } catch (error) {
        console.log(`${label} ${agent.id} subagents skipped: ${error?.message ?? error}`);
      }
    }
    running.push({
      id: agent.id,
      title: agent.title ?? null,
      runningSubagents,
    });
  }
  await writeFile(file, `${JSON.stringify(running, null, 2)}\n`, "utf8");
  console.log(`${label} snapshot: wrote ${running.length} running agent(s) to ${file}`);
}

async function runNudge(client, file, message, label) {
  let agents;
  try {
    const raw = await readFile(file, "utf8");
    agents = JSON.parse(raw);
  } catch (error) {
    console.log(`${label} nudge skipped: cannot read snapshot ${file}: ${error?.message ?? error}`);
    return;
  }
  if (!Array.isArray(agents)) {
    console.log(`${label} nudge skipped: snapshot ${file} is not a JSON array`);
    return;
  }
  for (const entry of agents) {
    const id = entry?.id;
    if (typeof id !== "string" || id.length === 0) {
      console.log(`${label} nudge skipped malformed entry: ${JSON.stringify(entry)}`);
      continue;
    }
    const text = resolveNudgeMessage(entry, message);
    try {
      const hasSubagents = (entry.runningSubagents ?? []).length > 0;
      const outcome = await nudgeAgent(client, id, text, hasSubagents);
      console.log(`${label} ${id} ${outcome}`);
    } catch (error) {
      console.log(`${label} ${id} failed: ${error?.message ?? error}`);
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function nudgeAgent(client, id, text, hasSubagents) {
  let lastError = new Error("the agent did not start");
  for (let attempt = 1; attempt <= NUDGE_ATTEMPTS; attempt += 1) {
    // Someone else continued it. Only the first message can still name the killed subagents.
    if (attempt > 1 || !hasSubagents) {
      const current = await client.fetchAgent(id);
      if (current?.agent.status === "running") return "already working, not nudged";
    }
    const messageId = randomUUID();
    let receipt;
    try {
      // Without a behavior the daemon takes this as an interrupt and cuts off a running turn.
      receipt = await client.sendAgentMessage(id, text, {
        activeTurnBehavior: "steer",
        messageId,
      });
    } catch (error) {
      lastError = error;
      await client.withdrawAgentQueueItem(id, messageId);
      continue;
    }
    if (receipt.deliveryStatus !== "queued") return "nudged";
    if (await deliveredFromQueue(client, id, messageId)) return "nudged";
  }
  throw new Error(`${lastError.message} (${NUDGE_ATTEMPTS} attempts; continue it by hand)`);
}

/**
 * The daemon answers "queued" when a start takes over five seconds. If that start then fails,
 * it holds the message until the agent's next prompt and delivers it, out of date, after that
 * turn. True once the agent has the message; false once it was taken back.
 */
async function deliveredFromQueue(client, id, messageId) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const queue = await client.listAgentQueue(id);
    const item = queue.items.find((entry) => entry.id === messageId);
    if (!item) return true;
    const late = Date.now() >= deadline;
    if (late || (queue.held && item.state === "queued")) {
      const result = await client.withdrawAgentQueueItem(id, messageId);
      if (result.withdrawn) return false;
      if (result.reason === "not_found") return true;
      // The provider has it and may still start, so a second message could arrive twice.
      if (late) throw new Error("still starting after 60 s; look at it by hand");
    }
    await sleep(START_POLL_MS);
  }
}

function resolveNudgeMessage(entry, message) {
  if (typeof message === "string" && message.length > 0 && message !== DEFAULT_MESSAGE) {
    return message;
  }
  // Name children by id: that is the label the parent used in `task` and the
  // address `hub send` accepts. The title is the model string for OMP children.
  const ids = (entry?.runningSubagents ?? [])
    .map((subagent) => subagent?.id)
    .filter((id) => typeof id === "string" && id.length > 0);
  if (ids.length === 0) {
    return message ?? DEFAULT_MESSAGE;
  }
  return (
    `${DEFAULT_MESSAGE} ` +
    `You had ${ids.length} subagent(s) running before the restart: [${ids.join(", ")}]. ` +
    `The restart killed them mid-task. They are parked in your hub roster ` +
    `(hub list status=parked). Do not re-launch them. Send each id a hub message: ` +
    `"The daemon restarted and killed you mid-task. Your last tool call did not finish; ` +
    `check what it already changed before you repeat it, then continue from where you left off." ` +
    `That revives the child from its own transcript. Its result auto-delivers when it yields; ` +
    `a hub wait on it can abort with "not running" while it revives — that is not a failure.`
  );
}

async function main() {
  const args = parseArgs(process.argv);
  const host = process.env.PASEO_NUDGE_URL || args.host;
  const password =
    process.env.PASEO_NUDGE_PASSWORD ||
    (process.env.PASEO_PASSWORD ? process.env.PASEO_PASSWORD : args.password);
  const label = args.snapshot ? "snapshot" : "nudge";

  const client = await connectOrSkip(host, password, label);
  if (!client) {
    return;
  }
  try {
    if (args.snapshot) {
      await runSnapshot(client, args.snapshot, label);
    } else {
      await runNudge(client, args.nudge, args.message, label);
    }
  } finally {
    await client.close().catch(() => {});
  }
}

export { runSnapshot, runNudge };

// realpath: the packaged runtime invokes this through symlinks
// (current -> releases/<id>, lib/deploy -> packages/cli/deploy), while
// import.meta.url is always the resolved file.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((error) => {
    console.log(`deploy-nudge failed: ${error?.message ?? error}`);
    process.exit(0);
  });
}
