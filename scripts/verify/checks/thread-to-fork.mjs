import fs from "node:fs";
import path from "node:path";

/** Real agents: `node scripts/verify/run.mjs thread-to-fork --up --no-itsaplan --no-code-server --no-commander`. */
export const meta = {
  name: "thread-to-fork",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "A thread the agent has answered goes to a fork with Cmd+Shift+Enter, with the agent idle and " +
    "compacted, and while it runs and still owes an answer. The fork knows the thread, the agent " +
    "hears no more of it. Also on a page and in the file viewer. An archived agent says why not.",
};

const TIMEOUT_MS = 180_000;
const UI_TIMEOUT_MS = 20_000;
const FORK_KEY = "ControlOrMeta+Shift+Enter";
const PAGE = { kind: "page", itemId: "page-1", title: "Plan" };
const state = {};

async function poll(read, accept, describe, timeoutMs = TIMEOUT_MS) {
  let last;
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${describe}; last: ${JSON.stringify(last)?.slice(0, 900)}`);
}

async function request(ctx, type, fields) {
  const response = await ctx.host().client.docThreadsRequest(type, { cwd: "", ...fields });
  if (response.error) throw new Error(`${type}: ${response.error}`);
  return response;
}

async function thread(ctx, id) {
  const { threads } = await request(ctx, "doc_threads.list.request", {
    agentId: state.agentId,
    subjects: true,
  });
  return threads.find((candidate) => candidate.id === id);
}

/** Until the thread has this many messages and nobody is on it. */
const settled = (ctx, id, count) =>
  poll(
    () => thread(ctx, id),
    ({ busy, delivery, messages }) =>
      messages.length >= count && !busy && delivery.state === "idle",
    `the thread did not get ${count} messages`,
  );

const create = async (ctx, fields) => {
  const { thread: created } = await request(ctx, "doc_threads.create.request", {
    agentId: state.agentId,
    send: true,
    ...fields,
  });
  return created.id;
};

const reply = (ctx, threadId, body, answeredBy) =>
  request(ctx, "doc_threads.reply.request", {
    threadId,
    body,
    send: true,
    ...(answeredBy ? { answeredBy } : {}),
  });

/** The agent's own chat, to see that it hears no more of a thread. */
const prompts = async (ctx) => {
  const { entries } = await ctx.host().client.fetchAgentTimeline(state.agentId, { limit: 0 });
  return JSON.stringify(entries);
};

const said = ({ messages }, index) => messages[index].body;

async function write(page, box, text, key = "Enter") {
  await box.getByTestId("thread-input").fill(text);
  await page.keyboard.press(key);
}

async function openFromList(page, id) {
  await page.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
  await page.getByTestId(`thread-row-${id}`).click({ timeout: UI_TIMEOUT_MS });
}

const boxOf = (page, text) => page.getByTestId("thread-box").filter({ hasText: text });

export const steps = [
  {
    id: "idle",
    label:
      "An idle agent, compacted since: the fork knows both answers, and gets the next messages",
    async run(ctx) {
      const { page } = ctx;
      const { client, home, httpUrl, serverId } = ctx.host();
      const root = path.join(fs.realpathSync(home), `fork-${ctx.stack.runId}`);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, "lamps.txt"), "north lamp\nsouth lamp\n");
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: root },
      });
      const model = (process.env.PASEO_VERIFY_MODEL ?? ctx.stack.commanderModel).replace(
        /^omp\//,
        "",
      );
      state.settings = {
        provider: "omp",
        model,
        modeId: "full",
        cwd: root,
        workspaceId: workspace.id,
      };
      const agent = await client.createAgent({
        ...state.settings,
        title: "House agent",
        initialPrompt:
          "Use no tools. Reply with only these two paragraphs, a blank line between them:\n\n" +
          "The blue lantern hangs above the north door.\n\nThe key is under the third step.",
      });
      state.agentId = agent.id;
      state.url = `${httpUrl}/h/${serverId}/workspace/${workspace.id}`;
      await client.waitForFinish(agent.id, TIMEOUT_MS);
      const { entries } = await client.fetchAgentTimeline(agent.id, { limit: 0 });
      const { messageId } = entries.findLast(({ item }) => item.type === "assistant_message").item;
      state.subject = { kind: "message", itemId: messageId };
      state.idle = await create(ctx, {
        subject: state.subject,
        anchor: { quote: "blue lantern", startLine: 1, endLine: 1 },
        body: "Pick a colour other than blue for the lantern. Reply with only that one word.",
      });
      await settled(ctx, state.idle, 2);
      await reply(ctx, state.idle, "Now pick an animal. Reply with only that one word.");
      const before = await settled(ctx, state.idle, 4);
      await client.waitForFinish(agent.id, TIMEOUT_MS);
      await client.sendAgentMessage(agent.id, "/compact");
      await client.waitForFinish(agent.id, TIMEOUT_MS);
      state.compacted = (await prompts(ctx)).includes("compaction");

      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.goto(`${state.url}?open=agent:${agent.id}`);
      const mark = page.getByTestId(`thread-mark-${state.idle}`);
      await mark.waitFor({ timeout: UI_TIMEOUT_MS });
      await openFromList(page, state.idle);
      const box = boxOf(page, "Pick a colour");
      await box.getByTestId("thread-fork-toggle").waitFor({ timeout: UI_TIMEOUT_MS });
      // The chat slides aside for the card.
      await page.waitForTimeout(600);
      const place = await box.boundingBox();
      await write(
        page,
        box,
        "Fork: which colour and which animal did you pick in this thread? Only the two words.",
        FORK_KEY,
      );
      await box.getByTestId("thread-fork-line").waitFor({ timeout: UI_TIMEOUT_MS });
      const first = await settled(ctx, state.idle, 6);
      ctx.expect(first.answeredBy === "fork", `Answered by a ${first.answeredBy}`);
      const [colour, animal] = [said(before, 1), said(before, 3)].map((word) =>
        word.replace(/\W/g, "").toLowerCase(),
      );
      const known = said(first, 5).toLowerCase();
      ctx.expect(known.includes(colour) && known.includes(animal), `${colour} ${animal}: ${known}`);
      await write(page, box, "Fork, second: repeat only the colour.");
      await settled(ctx, state.idle, 8);
      await write(page, box, "Fork, third: repeat only the animal.");
      const last = await settled(ctx, state.idle, 10);
      ctx.expect(said(last, 9).toLowerCase().includes(animal), `Still knows: ${said(last, 9)}`);
      ctx.expect(!(await prompts(ctx)).includes("Fork, "), "The agent heard nothing of it");

      await box.getByTestId("thread-summarize").waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await box.getByTestId("thread-message-user").count()) === 5, "All messages show");
      ctx.expect((await page.getByTestId("thread-box").count()) === 1, "One card");
      ctx.expect((await box.getByTestId("thread-fork-toggle").count()) === 0, "No toggle any more");
      ctx.expect(await mark.isVisible(), "The mark is still at the text");
      const row = await page.getByTestId("thread-stream-row").first().innerText();
      ctx.expect(!row.includes("Fork,"), `The agent's row names its own question: ${row}`);
      const now = await box.boundingBox();
      ctx.expect(Math.abs(now.x - place.x) < 2, "The card is where it was");
      await ctx.shot("idle");
      await box.getByTestId("thread-minimise").click();
      return `compacted: ${state.compacted}; ${colour}, ${animal} → ${known}`;
    },
  },
  {
    id: "running",
    label: "A running agent that owes an answer gives it once, above the line; the fork the rest",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const id = await create(ctx, {
        subject: state.subject,
        anchor: { quote: "third step", startLine: 1, endLine: 1 },
        body: "Pick a fruit. Reply with only that one word.",
      });
      await settled(ctx, id, 2);
      await reply(ctx, id, "Pick a metal. Reply with only that one word.");
      await settled(ctx, id, 4);
      await client.sendAgentMessage(
        state.agentId,
        "Run 6 separate bash calls, one after the other: call N runs exactly: sleep 5; echo step-N",
      );
      await page.waitForTimeout(4_000);
      await openFromList(page, id);
      const box = boxOf(page, "Pick a fruit");
      await box.getByTestId("thread-fork-toggle").waitFor({ timeout: UI_TIMEOUT_MS });
      await write(page, box, "Owed: pick a river. Reply with only that one word.");
      await poll(
        () => thread(ctx, id),
        (now) => now.messages.length === 5,
        "not sent",
      );
      ctx.expect((await thread(ctx, id)).messages.length === 5, "The agent has not answered yet");
      await box.getByTestId("thread-fork-toggle").click();
      await write(page, box, "Fork: which fruit and metal did you pick? Only the two words.");
      const done = await settled(ctx, id, 8);
      const [fruit, metal, river] = [1, 3, 5].map((index) => said(done, index));
      ctx.expect(done.messages[4].body.startsWith("Owed"), "The owed question");
      ctx.expect(done.messages[5].author === "agent", "has its answer below it");
      ctx.expect(done.messages[6].kind === "fork", "and above the line");
      ctx.expect(done.messages.length === 8, `${done.messages.length} messages: no second answer`);
      const known = said(done, 7).toLowerCase();
      const word = (text) => text.replace(/\W/g, "").toLowerCase();
      ctx.expect(known.includes(word(fruit)) && known.includes(word(metal)), `Knows: ${known}`);
      await write(page, box, "Fork, second: which river did the main chat pick? One word.");
      const second = await settled(ctx, id, 10);
      ctx.expect(
        word(said(second, 9)).includes(word(river)),
        `Heard of the late answer: ${river} → ${said(second, 9)}`,
      );
      await write(page, box, "Fork, third: say OK.");
      await settled(ctx, id, 12);
      await ctx.shot("running");
      await client.waitForFinish(state.agentId, TIMEOUT_MS);
      ctx.expect((await thread(ctx, id)).messages.length === 12, "The agent added nothing more");
      ctx.expect(!(await prompts(ctx)).includes("Fork, "), "The agent heard nothing of the fork's");
      await box.getByTestId("thread-minimise").click();
      return `${fruit}, ${metal}, ${river} → ${known}; ${said(second, 9)}`;
    },
  },
  {
    id: "places",
    label: "The same on a page and in the file viewer, where a new comment can start with a fork",
    async run(ctx) {
      const { page } = ctx;
      const onPage = await create(ctx, {
        subject: PAGE,
        anchor: { quote: "plan", startLine: 1, endLine: 1 },
        body: "Pick a tree for the plan. Reply with only that one word.",
      });
      const tree = said(await settled(ctx, onPage, 2), 1);
      await openFromList(page, onPage);
      const box = boxOf(page, "Pick a tree");
      await write(page, box, "Fork: which tree did you pick? One word.", FORK_KEY);
      const turned = await settled(ctx, onPage, 4);
      const word = (text) => text.replace(/\W/g, "").toLowerCase();
      ctx.expect(turned.answeredBy === "fork", "The page's thread is a fork's");
      ctx.expect(word(said(turned, 3)).includes(word(tree)), `${tree} → ${said(turned, 3)}`);

      const onFile = await create(ctx, {
        path: "lamps.txt",
        anchor: { quote: "north lamp", startLine: 1, endLine: 1 },
        body: "Pick a metal for this lamp. Reply with only that one word.",
      });
      const metal = said(await settled(ctx, onFile, 2), 1);
      const file = Buffer.from("lamps.txt").toString("base64url");
      state.fileUrl = `${state.url}?open=${encodeURIComponent(`file:${file}`)}`;
      await page.goto(state.fileUrl);
      const card = page.getByTestId(`file-thread-${onFile}`);
      await card.waitFor({ timeout: UI_TIMEOUT_MS });
      await card.getByTestId("thread-input").fill("Fork: which metal did you pick? One word.");
      await page.keyboard.press(FORK_KEY);
      await card.getByTestId("thread-fork-line").waitFor({ timeout: UI_TIMEOUT_MS });
      const comment = await settled(ctx, onFile, 4);
      ctx.expect(comment.answeredBy === "fork", "The comment is a fork's");
      ctx.expect(word(said(comment, 3)).includes(word(metal)), `${metal} → ${said(comment, 3)}`);
      await card.getByTestId("thread-summarize").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("file");

      await page.locator(".cm-line", { hasText: "south lamp" }).hover();
      await page.getByTestId("file-thread-add").click();
      const fresh = page.getByTestId("file-thread-new");
      await fresh.getByTestId("thread-fork-toggle").click();
      await ctx.shot("file-new");
      await write(page, fresh, "New by a fork: say OK.");
      const { threads } = await poll(
        () => request(ctx, "doc_threads.list.request", { agentId: state.agentId, subjects: true }),
        ({ threads: all }) =>
          all.some(({ messages }) => said({ messages }, 0).startsWith("New by")),
        "no new comment",
      );
      const started = threads.find(({ messages }) => said({ messages }, 0).startsWith("New by"));
      ctx.expect(started.answeredBy === "fork", "The new comment is a fork's");
      return `${tree}, ${metal}`;
    },
  },
  {
    id: "refused",
    label: "An archived agent cannot be forked: the reason shows, and the text stays",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      // A chat goes away with its agent. Its comment on a file stays.
      const id = await create(ctx, {
        path: "lamps.txt",
        anchor: { quote: "south lamp", startLine: 2, endLine: 2 },
        body: "Say OK, nothing else.",
      });
      await settled(ctx, id, 2);
      await client.createAgent({
        ...state.settings,
        title: "Keeps the workspace",
        initialPrompt: "Reply with only OK. Use no tools.",
      });
      await client.archiveAgent(state.agentId);
      const refusal = await reply(ctx, id, "Not sent", "fork").catch(({ message }) => message);
      ctx.expect(/archived/.test(String(refusal)), `The host refuses: ${refusal}`);
      await page.goto(state.fileUrl);
      const card = page.getByTestId(`file-thread-${id}`);
      await card.waitFor({ timeout: UI_TIMEOUT_MS });
      await write(page, card, "Not sent either", FORK_KEY);
      await page.getByText("This agent is archived, so").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("refused");
      await poll(
        () => card.getByTestId("thread-input").inputValue(),
        (value) => value === "Not sent either",
        "the text did not stay in the field",
        UI_TIMEOUT_MS,
      );
      ctx.expect((await thread(ctx, id)).messages.length === 2, "Nothing was added");
      return String(refusal);
    },
  },
];
