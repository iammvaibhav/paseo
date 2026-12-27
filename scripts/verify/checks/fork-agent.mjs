import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getWorktreeRoot } from "../lib/paths.mjs";

/**
 * Each codeword is given in a turn of its own, so the ones an agent can name show which
 * conversation it holds. Unit tests cannot cover this: which history a fork gets depends on how
 * the installed omp resolves the copied session file.
 */
export const meta = {
  name: "fork-agent",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Forks of a real omp agent hold the conversation they were forked from: all of it, up to an earlier answer, up to an answer after another agent's message, while the source works, after a daemon restart, through the chat's fork buttons, and from another provider. What a fork learns stays in it: neither the next fork nor the source has it.",
};

const execFileAsync = promisify(execFile);
const UI_TIMEOUT_MS = 45_000;
const AGENT_TIMEOUT_MS = 240_000;
const FIRST = "MANGO-17";
const SECOND = "TEAPOT-42";
const FORK_ONLY = "ZEBRA-63";
const OTHER_PROVIDER = "PELICAN-99";
const ASK =
  "Which codewords did I give you in this conversation? Reply with only the codewords. Use no tools.";
const remember = (word) => `Remember this codeword: ${word}. Reply with only OK. Use no tools.`;
const WORK = "Run `sleep 25` with your shell tool, then reply with only FINISHED.";

const state = { dir: null, workspaceId: null, model: null, sourceId: null };

async function readTimeline(client, agentId) {
  const { entries } = await client.fetchAgentTimeline(agentId, { limit: 200 });
  return entries.map((entry) => entry.item);
}

/**
 * Waits for the agent's answer to `prompt`. Being idle is not enough: before its first turn a fork
 * is idle too, and its last answer is one it copied.
 */
async function finishTurn(ctx, agentId, prompt) {
  const { client } = ctx.host();
  for (const deadline = Date.now() + AGENT_TIMEOUT_MS; ; ) {
    const finished = await client.waitForFinish(agentId, AGENT_TIMEOUT_MS);
    ctx.expect(finished.status === "idle", `the turn ended ${finished.status}`);
    const items = await readTimeline(client, agentId);
    const asked = items.findLastIndex((item) => item.type === "user_message");
    const answer = items.slice(asked + 1).findLast((item) => item.type === "assistant_message");
    if (answer && items[asked]?.text.includes(prompt)) return answer.text;
    ctx.expect(Date.now() < deadline, `no answer to "${prompt}"`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function tell(ctx, agentId, text) {
  await ctx.host().client.sendAgentMessage(agentId, text);
  return finishTurn(ctx, agentId, text);
}

/** The answer to `ASK`, checked against the codewords the agent should and should not hold. */
async function expectCodewords(ctx, agentId, { has, lacks = [] }) {
  const answer = await finishTurn(ctx, agentId, ASK);
  for (const word of has) ctx.expect(answer.includes(word), `${word} missing from "${answer}"`);
  for (const word of [...lacks, FORK_ONLY]) {
    ctx.expect(!answer.includes(word), `${word} leaked into "${answer}"`);
  }
  return answer;
}

/** Forks the source with the last fork button in `scope`, asks in the new tab, returns the fork's id. */
async function forkWithButton(ctx, scope) {
  const { page } = ctx;
  const { client, httpUrl, serverId } = ctx.host();
  const agentIds = async () => (await client.fetchAgents()).entries.map((entry) => entry.agent.id);
  const before = new Set(await agentIds());
  await page.goto(
    `${httpUrl}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(state.sourceId)}`,
    { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS },
  );
  const trigger = page
    .locator(`${scope} [data-testid="assistant-fork-menu-trigger"]:visible`)
    .last();
  await trigger.click({ timeout: UI_TIMEOUT_MS });
  await page.locator('[data-testid="assistant-fork-menu-new-tab"]:visible').click();
  await trigger.waitFor({ state: "hidden", timeout: UI_TIMEOUT_MS });
  const composer = page.locator('[data-testid="message-input-root"]:visible').first();
  await composer.locator("textarea, [contenteditable=true]").first().click();
  await page.keyboard.type(ASK);
  await page.keyboard.press("Enter");
  let forkId;
  for (const deadline = Date.now() + UI_TIMEOUT_MS; !forkId && Date.now() < deadline; ) {
    await page.waitForTimeout(250);
    forkId = (await agentIds()).find((id) => !before.has(id));
  }
  ctx.expect(Boolean(forkId), "sending the message in the fork's tab started no agent");
  return forkId;
}

async function startWork(ctx) {
  const { client } = ctx.host();
  await client.sendAgentMessage(state.sourceId, WORK);
  await client.waitForAgentUpsert(state.sourceId, (agent) => agent.status === "running", 30_000);
}

async function forkAndAsk(ctx, sourceId, expected, options) {
  const { agentId } = await ctx.host().client.forkAgent(sourceId, ASK, options);
  return { agentId, answer: await expectCodewords(ctx, agentId, expected) };
}

export const steps = [
  {
    id: "source",
    label: "A real omp agent learns two codewords in two turns",
    async run(ctx) {
      const { client, home } = ctx.host();
      state.dir = path.join(home, "projects", `fork-agent-${ctx.stack.runId}`);
      await fsp.mkdir(state.dir, { recursive: true });
      const created = await client.createWorkspace({
        source: { kind: "directory", path: state.dir },
      });
      state.workspaceId = created.workspace.id;
      state.model = (ctx.stack.commanderModel ?? "").replace(/^omp\//, "");
      const agent = await client.createAgent({
        provider: "omp",
        model: state.model,
        cwd: state.dir,
        workspaceId: state.workspaceId,
        title: "Fork source",
      });
      state.sourceId = agent.id;
      await tell(ctx, agent.id, remember(FIRST));
      // omp stores a message from an agent as a prompt; the chat shows it as a card.
      await client.sendAgentMessage(agent.id, "Reply with only NOTED. Use no tools.", {
        sourceAgentId: agent.id,
      });
      for (const deadline = Date.now() + AGENT_TIMEOUT_MS; ; ) {
        const items = await readTimeline(client, agent.id);
        const card = items.findIndex((item) => item.type === "tool_call");
        const noted = items
          .slice(card + 1)
          .some((item) => item.type === "assistant_message" && item.text.includes("NOTED"));
        if (card > 0 && noted) break;
        ctx.expect(Date.now() < deadline, "no answer to the message from an agent");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await client.waitForFinish(agent.id, AGENT_TIMEOUT_MS);
      await tell(ctx, agent.id, remember(SECOND));
      return `${agent.id} (${state.model})`;
    },
  },
  {
    id: "whole",
    label: "A fork holds the whole conversation, and learns a codeword of its own",
    async run(ctx) {
      const { agentId, answer } = await forkAndAsk(ctx, state.sourceId, { has: [FIRST, SECOND] });
      await tell(ctx, agentId, remember(FORK_ONLY));
      return answer;
    },
  },
  {
    id: "earlier-answer",
    label: "A second fork, at the first answer, holds only the first turn",
    async run(ctx) {
      const items = await readTimeline(ctx.host().client, state.sourceId);
      const firstAnswer = items.find((item) => item.type === "assistant_message");
      const { answer } = await forkAndAsk(
        ctx,
        state.sourceId,
        { has: [FIRST], lacks: [SECOND] },
        { boundaryMessageId: firstAnswer.messageId },
      );
      return answer;
    },
  },
  {
    id: "last-answer",
    label: "A fork at the last answer holds everything, though an agent's message came before it",
    async run(ctx) {
      const items = await readTimeline(ctx.host().client, state.sourceId);
      const lastAnswer = items.findLast((item) => item.type === "assistant_message");
      const { answer } = await forkAndAsk(
        ctx,
        state.sourceId,
        { has: [FIRST, SECOND] },
        { boundaryMessageId: lastAnswer.messageId },
      );
      return answer;
    },
  },
  {
    id: "busy-source",
    label: "Forking a working agent leaves its turn alone",
    async run(ctx) {
      const { client } = ctx.host();
      await startWork(ctx);
      const { answer } = await forkAndAsk(ctx, state.sourceId, { has: [FIRST, SECOND] });
      const { entries } = await client.fetchAgents();
      const during = entries.find((entry) => entry.agent.id === state.sourceId)?.agent.status;
      const last = await finishTurn(ctx, state.sourceId, WORK);
      ctx.expect(last.includes("FINISHED"), `the source ended with "${last}"`);
      return `${answer}; the source was ${during} meanwhile`;
    },
  },
  {
    id: "other-provider",
    label: "A fork onto another provider carries the chat along",
    async run(ctx) {
      const { client } = ctx.host();
      const source = await client.createAgent({
        provider: "mock",
        cwd: state.dir,
        workspaceId: state.workspaceId,
        title: "Mock fork source",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "Start",
        featureValues: {
          mockTimelineTurns: [
            [
              { type: "user_message", text: remember(OTHER_PROVIDER) },
              { type: "assistant_message", messageId: "noted", text: "OK" },
            ],
          ],
        },
      });
      await client.waitForAgentUpsert(source.id, (agent) => agent.status === "idle", 20_000);
      const { answer } = await forkAndAsk(
        ctx,
        source.id,
        { has: [OTHER_PROVIDER] },
        { overrides: { provider: "omp", model: state.model } },
      );
      return answer;
    },
  },
  {
    id: "fork-button",
    label: "The chat's fork button opens a tab whose first message continues the conversation",
    async run(ctx) {
      const { page } = ctx;
      const forkId = await forkWithButton(ctx, "body");
      const answer = await expectCodewords(ctx, forkId, { has: [FIRST, SECOND] });
      await page
        .locator('[data-testid="agent-chat-scroll"]:visible')
        .getByText(SECOND)
        .last()
        .waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("fork-tab");
      return answer;
    },
  },
  {
    id: "fork-button-busy",
    label: "The fork button of the running turn opens a tab that knows the work under way",
    async run(ctx) {
      const { client } = ctx.host();
      await startWork(ctx);
      const forkId = await forkWithButton(ctx, '[data-testid="turn-working-indicator"]');
      const answer = await expectCodewords(ctx, forkId, { has: [FIRST, SECOND] });
      const asked = (await readTimeline(client, forkId))
        .filter((item) => item.type === "user_message")
        .map((item) => item.text);
      ctx.expect(asked.includes(WORK), "the fork lacks the prompt of the running turn");
      await finishTurn(ctx, state.sourceId, WORK);
      return answer;
    },
  },
  {
    id: "restart",
    label: "After a daemon restart the source still forks, and wakes in its own conversation",
    async run(ctx) {
      const { client, home } = ctx.host();
      const cli = path.join(getWorktreeRoot(), "packages/cli/bin/paseo");
      await execFileAsync(process.execPath, [cli, "daemon", "restart"], {
        env: { ...process.env, PASEO_HOME: home },
        timeout: 120_000,
      });
      const isBack = () =>
        client.fetchAgents().then(
          () => true,
          () => false,
        );
      for (const deadline = Date.now() + 60_000; !(await isBack()); ) {
        ctx.expect(Date.now() < deadline, "the daemon did not come back");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const { answer } = await forkAndAsk(ctx, state.sourceId, { has: [FIRST, SECOND] });
      await client.sendAgentMessage(state.sourceId, ASK);
      const own = await expectCodewords(ctx, state.sourceId, { has: [FIRST, SECOND] });
      return `fork: ${answer}; source: ${own}`;
    },
  },
];
