import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnDaemonHost, waitForDaemonHealth } from "../lib/daemon.mjs";

export const meta = {
  name: "notify-once-per-turn",
  tier: "fleet",
  hosts: 2,
  video: false,
  description:
    "An agent on a peer is steered four times and its host restarts mid-turn; every call names the same webhook and the same agent on the other host, and the webhook is a persistentNotify target too. Each gets one report for the turn, carrying every call's context once and in order. The next turn gets its own.",
};

// The MCP SDK and bcryptjs live in the server package, not the repo root.
const serverRequire = createRequire(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/server/package.json"),
);
const importFromServer = (specifier) =>
  import(pathToFileURL(serverRequire.resolve(specifier)).href);

const CLIENT_NAME = "notify-once";
const HOOK_NAME = "notify-once-hook";
const TOKEN = randomBytes(24).toString("hex");
// PASEO_VERIFY_NOTIFY_PROVIDER runs the check on a real agent, e.g. "omp/anthropic/claude-haiku-5-5".
const REAL_PROVIDER = process.env.PASEO_VERIFY_NOTIFY_PROVIDER;
const LONG_RUN = REAL_PROVIDER ?? "mock/one-minute-stream";
const FAST_RUN = REAL_PROVIDER ?? "mock/e2e-fast-stream";
const LONG_PROMPT =
  "Run `sleep 40` in the shell, in the foreground. Then answer with one word: done.";

let webhook;
const received = [];
const state = {};

async function pollUntil(fetchValue, { timeoutMs = 240_000, intervalMs = 500 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fetchValue();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

/** One tool call on a fresh /mcp/fleet connection to the commander. */
async function call(ctx, name, args) {
  const { Client } = await importFromServer("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await importFromServer(
    "@modelcontextprotocol/sdk/client/streamableHttp.js",
  );
  const client = new Client({ name: CLIENT_NAME, version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ctx.host("commander").httpUrl}/mcp/fleet`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: 120_000,
    });
    const text = result.content?.map((block) => block.text ?? "").join(" ") ?? "";
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    return result.structuredContent;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function waitForExit(pid, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/** The reports about the worker in the receiving agent's chat, where each is a tool row. */
async function reportsInChat(ctx) {
  const page = await call(ctx, "fleet_get_transcript", { agentId: state.receiver, limit: 200 });
  return (page.entries ?? [])
    .map((entry) => entry.item)
    .filter((item) => item?.name === "agent_finished" && item.detail?.text.includes(state.worker))
    .map((item) => item.detail.text);
}

const finishes = () => received.filter((event) => event.type === "paseo.agent.finished");

/** Steers the worker with both receivers named, as one more call for its turn. */
async function steer(ctx, notifyContext) {
  const sent = await call(ctx, "fleet_send_prompt", {
    agentId: state.worker,
    prompt: `Note ${notifyContext}: nothing to do for it, carry on.`,
    mode: "steer",
    notifyTargets: state.targets,
    notifyContext,
  });
  ctx.expect(sent.notify?.armed === true, `${notifyContext}: callback armed`);
  return sent.turnId;
}

export const steps = [
  {
    id: "setup",
    label: "Register an MCP client and one webhook target on both hosts",
    narrate: "A client token, a local webhook receiver, and the same notify target on both hosts.",
    async run(ctx) {
      const { hashSync } = (await importFromServer("bcryptjs")).default;
      webhook = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        received.push(JSON.parse(raw));
        res.end("{}");
      });
      const listening = Promise.withResolvers();
      webhook.listen(0, "127.0.0.1", () => listening.resolve());
      await listening.promise;
      const url = `http://127.0.0.1:${webhook.address().port}/hook`;
      for (const host of ["commander", "peer-b"]) {
        const configPath = path.join(ctx.host(host).home, "config.json");
        const config = JSON.parse(await fsp.readFile(configPath, "utf8"));
        config.agents.providers.mock = { enabled: true };
        config.daemon = config.daemon ?? {};
        config.daemon.mcp = config.daemon.mcp ?? {};
        config.daemon.mcp.notifyTargets = [{ name: HOOK_NAME, url }];
        if (host === "commander") {
          config.daemon.mcp.remoteClients = [{ name: CLIENT_NAME, tokenHash: hashSync(TOKEN, 4) }];
        }
        await fsp.writeFile(configPath, JSON.stringify(config, null, 2));
      }
      return `webhook ${url}`;
    },
  },
  {
    id: "steer",
    label: "Start a worker on the peer and steer it with the same receivers",
    narrate: "One create and three steers name the same webhook and the same agent.",
    async run(ctx) {
      const create = async (host, title, provider, extra) => {
        const cwd = path.join(ctx.host(host).home, "projects", "notify-once");
        await fsp.mkdir(cwd, { recursive: true });
        const created = await call(ctx, "fleet_create_agent", {
          host: host === "commander" ? "local" : host,
          cwd,
          isolation: "local",
          provider,
          title,
          ...extra,
        });
        ctx.expect(Boolean(created.agentId), `${title} created`);
        return created;
      };
      state.receiver = (
        await create("commander", "notify-once receiver", FAST_RUN, {
          initialPrompt: "Answer every message with one word: ok.",
        })
      ).agentId;
      state.targets = [HOOK_NAME, { agent: state.receiver }];
      const worker = await create("peer-b", "notify-once worker", LONG_RUN, {
        initialPrompt: LONG_PROMPT,
        notifyTargets: state.targets,
        notifyContext: "first",
        persistentNotify: [{ target: HOOK_NAME, context: "standing" }],
      });
      state.worker = worker.agentId;
      state.turns = [worker.turnId];
      for (const context of ["second", "first", "third"]) {
        state.turns.push(await steer(ctx, context));
      }
      ctx.expect(new Set(state.turns).size === 1, `all in one turn: ${state.turns}`);
      return JSON.stringify(state);
    },
  },
  {
    id: "restart",
    label: "Restart the worker's host mid-turn, resume the worker and steer once more",
    narrate: "The restarted host resumes the run as a new turn, which arms the persistent target.",
    async run(ctx) {
      const peer = ctx.host("peer-b");
      const pidInfo = JSON.parse(readFileSync(path.join(peer.home, "paseo.pid"), "utf8"));
      process.kill(pidInfo.pid, "SIGTERM");
      ctx.expect(await waitForExit(pidInfo.pid, 60_000), `peer daemon ${pidInfo.pid} exited`);
      if (peer.pid && peer.pid !== pidInfo.pid) await waitForExit(peer.pid, 30_000);
      spawnDaemonHost({
        hostName: "peer-b",
        homeDir: peer.home,
        port: peer.port,
        password: ctx.password,
      });
      await waitForDaemonHealth({
        homeDir: peer.home,
        expectedPort: peer.port,
        timeoutMs: 60_000,
      });
      const resumed = await pollUntil(() =>
        call(ctx, "fleet_send_prompt", {
          agentId: state.worker,
          prompt: `The daemon restarted. Start over: ${LONG_PROMPT}`,
          mode: "steer",
        }).catch(() => null),
      );
      ctx.expect(Boolean(resumed), "worker resumed");
      state.resumedTurn = await steer(ctx, "fourth");
      ctx.expect(finishes().length === 0, "nothing reported before the turn ends");
      return `resumed in turn ${state.resumedTurn}`;
    },
  },
  {
    id: "report",
    label: "Each receiver gets one report with every context",
    narrate: "One webhook event and one chat message, each with the four contexts in order.",
    async run(ctx) {
      await pollUntil(() => finishes().length > 0);
      await pollUntil(async () => (await reportsInChat(ctx)).length > 0, { timeoutMs: 30_000 });
      // Give a duplicate the chance to show up before counting.
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const chat = await reportsInChat(ctx);
      await fsp.writeFile(
        path.join(ctx.artifactsDir, "notify-once-per-turn.json"),
        JSON.stringify({ state, received, chat }, null, 2),
      );
      const contexts = ["first", "second", "third", "fourth"];
      ctx.expect(finishes().length === 1, `one webhook report, got ${finishes().length}`);
      const [event] = finishes();
      ctx.expect(
        JSON.stringify(event.contexts) === JSON.stringify(contexts) && event.context === "fourth",
        `webhook contexts: ${JSON.stringify([event.context, event.contexts])}`,
      );
      ctx.expect(event.agent.turnId === state.resumedTurn, "the report is the resumed turn's");
      ctx.expect(chat.length === 1, `one chat report, got ${chat.length}`);
      ctx.expect(
        chat[0].includes(`Your contexts:\n${contexts.map((context) => `- ${context}`).join("\n")}`),
        `chat report lists the contexts: ${chat[0]}`,
      );
      return chat[0];
    },
  },
  {
    id: "next-turn",
    label: "The next turn gets its own report",
    narrate: "A prompt to the idle worker is reported on its own.",
    async run(ctx) {
      await call(ctx, "fleet_send_prompt", {
        agentId: state.worker,
        prompt: "Answer with one word: next.",
        notifyTargets: [HOOK_NAME],
        notifyContext: "next",
      });
      const next = await pollUntil(() => finishes()[1]);
      ctx.expect(Boolean(next), "a second report arrived");
      ctx.expect(
        JSON.stringify(next.contexts) === JSON.stringify(["next"]),
        `its contexts: ${JSON.stringify(next.contexts)}`,
      );
      ctx.expect(finishes().length === 2, `two reports for two turns, got ${finishes().length}`);
      return `turns ${finishes().map((event) => event.agent.turnId)}`;
    },
  },
  {
    id: "cleanup",
    label: "Close the webhook receiver",
    narrate: "Receiver closed.",
    async run() {
      webhook?.close();
      return "closed";
    },
  },
];
