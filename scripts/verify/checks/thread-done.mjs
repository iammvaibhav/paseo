import fs from "node:fs";
import path from "node:path";

/** A real agent: `node scripts/verify/run.mjs thread-done --up --no-itsaplan --no-code-server --no-commander`. */
export const meta = {
  name: "thread-done",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    'The word "Done" that ends a turn after a thread\'s question does not show in the chat, also ' +
    "after other work and at phone width. Any other text does, and so does the word in a normal turn.",
};

const TIMEOUT_MS = 180_000;
const UI_TIMEOUT_MS = 20_000;
const state = {};

const items = async (ctx) => {
  const { client } = ctx.host();
  const { entries } = await client.fetchAgentTimeline(state.agentId, { limit: 0 });
  return entries.map(({ item }) => item);
};

/** Asks in the thread and waits for the whole turn. Returns the texts the agent wrote in its chat. */
async function ask(ctx, body) {
  const { client } = ctx.host();
  const before = (await items(ctx)).length;
  const request = state.threadId
    ? { type: "doc_threads.reply.request", threadId: state.threadId }
    : {
        type: "doc_threads.create.request",
        agentId: state.agentId,
        subject: state.subject,
        anchor: { quote: "blue lantern", startLine: 1, endLine: 1 },
      };
  const { type, ...fields } = request;
  const response = await client.docThreadsRequest(type, { cwd: "", body, send: true, ...fields });
  if (response.error) throw new Error(response.error);
  state.threadId ??= response.thread.id;
  await client.waitForFinish(state.agentId, TIMEOUT_MS);
  const turn = (await items(ctx)).slice(before);
  ctx.expect(
    turn.some(({ type: kind, name }) => kind === "tool_call" && /reply_to_thread/.test(name)),
    "The agent answered in the thread",
  );
  return turn.filter(({ type: kind }) => kind === "assistant_message").map(({ text }) => text);
}

const shownDone = (page) =>
  page.getByTestId("assistant-message").filter({ hasText: /^\s*Done\.?\s*$/i });

export const steps = [
  {
    id: "hidden",
    label: "The word is stored but not shown, also when the agent works after its reply",
    async run(ctx) {
      const { page } = ctx;
      const { client, home, httpUrl, serverId } = ctx.host();
      const root = path.join(fs.realpathSync(home), `done-${ctx.stack.runId}`);
      fs.mkdirSync(root, { recursive: true });
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: root },
      });
      const model = (process.env.PASEO_VERIFY_MODEL ?? ctx.stack.commanderModel).replace(
        /^omp\//,
        "",
      );
      const agent = await client.createAgent({
        provider: "omp",
        model,
        modeId: "full",
        cwd: root,
        workspaceId: workspace.id,
        title: "Lantern agent",
        initialPrompt:
          "Use no tools. Reply with only: The blue lantern hangs above the north door.",
      });
      state.agentId = agent.id;
      await client.waitForFinish(agent.id, TIMEOUT_MS);
      const { entries } = await client.fetchAgentTimeline(agent.id, { limit: 0 });
      const { messageId } = entries.findLast(({ item }) => item.type === "assistant_message").item;
      state.subject = { kind: "message", itemId: messageId };
      const plain = await ask(ctx, "Which colour is it? One word.");
      const worked = await ask(
        ctx,
        "Reply here in the thread with OK first. After that reply, run `echo noted` with bash, and then end your turn.",
      );
      ctx.expect(/^\s*Done\.?\s*$/i.test(plain.at(-1)), `Ends with the word: ${plain.at(-1)}`);
      ctx.expect(/^\s*Done\.?\s*$/i.test(worked.at(-1)), `Ends with the word: ${worked.at(-1)}`);

      await page.setViewportSize({ width: 1400, height: 900 });
      state.url = `${httpUrl}/h/${serverId}/workspace/${workspace.id}?open=agent:${agent.id}`;
      await page.goto(state.url);
      await page.getByTestId("thread-stream-row").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(1_000);
      ctx.expect((await shownDone(page).count()) === 0, "The word does not show");
      await ctx.shot("wide");
      return JSON.stringify({ plain, worked });
    },
  },
  {
    id: "main-chat",
    label: "What the user asks for in the main chat shows there, live and after a reload",
    async run(ctx) {
      const { page } = ctx;
      const said = await ask(
        ctx,
        "Please write the name of one river in the main chat, not here. Only the name there.",
      );
      const river = said.at(-1).trim();
      ctx.expect(!/^Done\.?$/i.test(river), `The agent wrote it in the main chat: ${river}`);
      const shown = page.getByTestId("assistant-message").filter({ hasText: river });
      await shown.last().waitFor({ timeout: UI_TIMEOUT_MS });
      await page.reload();
      await shown.last().waitFor({ timeout: UI_TIMEOUT_MS });
      return river;
    },
  },
  {
    id: "normal",
    label: "In a normal turn the word shows; the same at phone width",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await client.sendAgentMessage(state.agentId, "Use no tools. Reply with only the word: Done");
      await client.waitForFinish(state.agentId, TIMEOUT_MS);
      await shownDone(page).waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await shownDone(page).count()) === 1, "Only the one of the normal turn");
      await ctx.shot("normal");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(state.url);
      await shownDone(page).waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await shownDone(page).count()) === 1, "The same on a phone");
      await ctx.shot("phone");
      await page.getByTestId("thread-stream-row").first().click();
      await page.getByTestId("thread-input").first().waitFor({ timeout: UI_TIMEOUT_MS });
      return "one";
    },
  },
];
