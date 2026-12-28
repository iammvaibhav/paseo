import fs from "node:fs";
import path from "node:path";

/** Real agents: `node scripts/verify/run.mjs archive-finished-threads --up --no-itsaplan --no-code-server --no-commander`. */
export const meta = {
  name: "archive-finished-threads",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Archive finished background threads closes the finished and the failed thread sent from the " +
    "message field. One that runs, one that waits for a permission, one whose subagent runs, and " +
    "a thread on selected text stay. Undo opens the closed ones again.",
};

const TIMEOUT_MS = 180_000;
const UI_TIMEOUT_MS = 20_000;
const QUESTIONS = {
  finished: "Finished: reply with only GREEN. Use no tools.",
  parent: "Parent of a subagent: reply with only BLUE. Use no tools.",
  failed: "Failed: run `sleep 170` with your shell tool, then reply with only RED.",
  running: "Running: run `sleep 175` with your shell tool, then reply with only GREY.",
  waiting: "Waiting for a permission: reply with only PINK. Use no tools.",
};
const ON_TEXT = "On selected text";
const state = { ids: {} };

async function poll(read, accept, describe, timeoutMs = TIMEOUT_MS) {
  let last;
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${describe}; last: ${JSON.stringify(last)?.slice(0, 600)}`);
}

async function request(ctx, type, fields) {
  const response = await ctx.host().client.docThreadsRequest(type, { cwd: "", ...fields });
  if (response.error) throw new Error(`${type}: ${response.error}`);
  return response;
}

/** The threads by the name each has here. */
async function threads(ctx) {
  const fields = { agentId: state.agentId, subjects: true };
  const list = (await request(ctx, "doc_threads.list.request", fields)).threads;
  return Object.fromEntries(
    Object.entries(state.ids).map(([name, id]) => [name, list.find((item) => item.id === id)]),
  );
}

const statuses = async (ctx) =>
  Object.fromEntries(Object.entries(await threads(ctx)).map(([name, item]) => [name, item.status]));

const create = async (ctx, name, fields) => {
  const { thread } = await request(ctx, "doc_threads.create.request", {
    agentId: state.agentId,
    ...fields,
  });
  state.ids[name] = thread.id;
};

export const steps = [
  {
    id: "threads",
    label: "A chat with a finished, a failed, a running and a waiting thread",
    async run(ctx) {
      const { client, home, httpUrl, serverId } = ctx.host();
      const root = path.join(fs.realpathSync(home), `threads-${ctx.stack.runId}`);
      fs.mkdirSync(root, { recursive: true });
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: root },
      });
      const model = (process.env.PASEO_VERIFY_MODEL ?? ctx.stack.commanderModel).replace(
        /^omp\//,
        "",
      );
      const settings = { provider: "omp", model, modeId: "full", cwd: root };
      const agent = await client.createAgent({
        ...settings,
        workspaceId: workspace.id,
        title: "House agent",
        initialPrompt: "Use no tools. Reply with only: The door is blue.",
      });
      state.agentId = agent.id;
      await client.waitForFinish(agent.id, TIMEOUT_MS);
      await Promise.all(
        Object.entries(QUESTIONS).map(([name, body]) =>
          create(ctx, name, {
            subject: { kind: "chat", itemId: "" },
            answeredBy: "fork",
            anchor: { quote: body, startLine: 1, endLine: 1 },
            body,
            send: true,
          }),
        ),
      );
      const { entries } = await client.fetchAgentTimeline(agent.id, { limit: 0 });
      const answer = entries.findLast(({ item }) => item.type === "assistant_message").item;
      await create(ctx, "onText", {
        subject: { kind: "message", itemId: answer.messageId },
        anchor: { quote: "door", startLine: 1, endLine: 1 },
        body: ON_TEXT,
      });
      const started = await poll(
        () => threads(ctx),
        (all) => all.finished.finished && all.parent.finished && all.waiting.finished,
        "the short answers did not finish",
      );
      const child = await client.createAgent({
        ...settings,
        workspaceId: workspace.id,
        title: "Subagent",
        labels: { "paseo.parent-agent-id": started.parent.forkAgentId },
        initialPrompt: "Run `sleep 45` with your shell tool, then reply with only DONE.",
      });
      state.childId = child.id;
      await client.setAgentMode(started.waiting.forkAgentId, "ask");
      await request(ctx, "doc_threads.reply.request", {
        threadId: state.ids.waiting,
        body: "Now run `touch lamp.txt` with your shell tool.",
        send: true,
      });
      await client.cancelAgent(started.failed.forkAgentId);
      const all = await poll(
        () => threads(ctx),
        (now) =>
          now.finished.finished &&
          now.failed.finished &&
          now.failed.delivery.state === "failed" &&
          !now.parent.finished &&
          !now.running.finished &&
          !now.waiting.finished &&
          now.waiting.unread,
        "the threads did not reach their states",
      );
      await ctx.page.setViewportSize({ width: 1400, height: 900 });
      await ctx.page.goto(
        `${httpUrl}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspace.id)}?open=${encodeURIComponent(`agent:${agent.id}`)}`,
      );
      return Object.entries(all)
        .map(([name, { finished }]) => `${name}: ${finished}`)
        .join(", ");
    },
  },
  {
    id: "archive",
    label: "The row closes the finished and the failed one, and nothing else",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await page.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
      const row = page.getByTestId("thread-list-archive-finished");
      await row.waitFor({ timeout: UI_TIMEOUT_MS });
      // The panel and the toast fade in.
      await page.waitForTimeout(500);
      await ctx.shot("list");
      const refused = await request(ctx, "doc_threads.resolve.request", {
        threadId: state.ids.running,
        resolved: true,
        onlyIfFinished: true,
      });
      ctx.expect(refused.thread.status === "open", "The host leaves a running thread open");
      await row.click();
      await page.getByTestId("threads-archived-undo").waitFor({ timeout: UI_TIMEOUT_MS });
      // The panel and the toast fade in.
      await page.waitForTimeout(500);
      await ctx.shot("archived");
      const after = await statuses(ctx);
      const closed = Object.keys(after).filter((name) => after[name] === "resolved");
      ctx.expect(
        closed.toSorted().join() === "failed,finished",
        `Closed: ${closed.join(", ") || "none"}`,
      );
      await row.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      const { entries } = await client.fetchAgents();
      const live = new Set(entries.map(({ agent }) => agent.id));
      ctx.expect(live.has(state.agentId), "The chat's own agent is not archived");
      return JSON.stringify(after);
    },
  },
  {
    id: "undo",
    label: "Undo opens both again",
    async run(ctx) {
      await ctx.page.getByTestId("threads-archived-undo").click({ timeout: UI_TIMEOUT_MS });
      const after = await poll(
        () => statuses(ctx),
        (all) => Object.values(all).every((status) => status === "open"),
        "Undo did not open the threads",
        UI_TIMEOUT_MS,
      );
      return JSON.stringify(after);
    },
  },
  {
    id: "later",
    label: "On a phone, a thread is offered once its subagent is done",
    async run(ctx) {
      const { page } = ctx;
      await poll(
        () => threads(ctx),
        (all) => all.parent.finished,
        "the thread with the subagent did not finish",
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await page.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
      const row = page.getByTestId("thread-list-archive-finished");
      await row.waitFor({ timeout: UI_TIMEOUT_MS });
      // The panel and the toast fade in.
      await page.waitForTimeout(500);
      await ctx.shot("phone");
      await row.click();
      const after = await poll(
        () => statuses(ctx),
        (all) => all.parent === "resolved",
        "the thread was not closed",
        UI_TIMEOUT_MS,
      );
      ctx.expect(
        after.waiting === "open" && after.onText === "open",
        `The others stay: ${JSON.stringify(after)}`,
      );
      return JSON.stringify(after);
    },
  },
];
