import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Threads in an agent's chat, with real agents: `node scripts/verify/run.mjs chat-threads --up --no-itsaplan --no-code-server`. */
export const meta = {
  name: "chat-threads",
  tier: "ui",
  hosts: 1,
  video: true,
  description:
    "A thread on selected chat text: the busy agent answers in it and goes on with its work, the " +
    "chat shows one row and never the prompt, follow-ups, list and close; a fork answers without " +
    "touching the agent or its files, and its summary reaches the agent once the user sends it.",
};

const UI_TIMEOUT_MS = 20_000;
const ANSWER_TIMEOUT_MS = 180_000;
const STEPS = 8;
// Also in the prompt that asks for it; the check means the agent's answer, which is the last.
const PHRASE = "the blue lantern hangs above the north door";
const PAGE_PHRASE = "The kitchen walls are painted sage green";
// Sentences of the daemon's prompt to the agent. None of it may be on screen.
const PROMPT_TEXT = [
  "reply_to_thread",
  "side thread and reads the answer there",
  "made at this moment",
];

const state = { timings: {} };

async function poll(read, accept, describe, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${describe}; last: ${JSON.stringify(last)?.slice(0, 600)}`);
}

/**
 * The left edge of the message with the phrase, inside the chat: the app's overlay scrollbar sticks
 * out by 2 px, and by that much the whole chat pane can be scrolled sideways.
 */
const textLeft = (page) =>
  page.evaluate((text) => {
    const messages = [...document.querySelectorAll('[data-message-text="true"]')];
    const message = messages.findLast((element) => element.textContent.includes(text));
    const chat = message.closest('[data-testid="agent-chat-scroll"]');
    return message.getBoundingClientRect().left - chat.getBoundingClientRect().left;
  }, PHRASE);

const threads = async (ctx) =>
  (
    await ctx.host().client.docThreadsRequest("doc_threads.list.request", {
      cwd: "",
      agentId: state.agentId,
      subjects: true,
    })
  ).threads;

const threadOf = (ctx, body) => async () =>
  (await threads(ctx)).find((thread) => thread.messages[0].body === body);

const answered = (ctx, body, messages) =>
  poll(
    threadOf(ctx, body),
    (thread) => thread?.messages.length === messages && thread.messages.at(-1).author === "agent",
    `No answer to "${body}"`,
    ANSWER_TIMEOUT_MS,
  );

const progress = () => {
  const file = path.join(state.root, "progress.txt");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").length : 0;
};

/** Drags over the phrase with the mouse, which also takes the focus from the message box. */
async function selectPhrase(page) {
  const rects = await page.evaluate((text) => {
    for (const content of [
      ...document.querySelectorAll('[data-message-text="true"]'),
    ].toReversed()) {
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.data.indexOf(text);
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        return [...range.getClientRects()].map((rect) => rect.toJSON());
      }
    }
    return null;
  }, PHRASE);
  if (!rects?.length) throw new Error(`"${PHRASE}" is not in the chat`);
  const [first, last] = [rects[0], rects.at(-1)];
  await page.mouse.move(first.left + 1, first.top + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(last.right - 1, last.top + last.height / 2, { steps: 12 });
  if (await page.getByTestId("thread-start").isVisible()) {
    throw new Error("The button showed before the drag ended");
  }
  await page.mouse.up();
}

/** Scrolls up to it, as a reader does. The chat then stops following the agent. */
async function scrollToPhrase(page) {
  await page.mouse.move(800, 400);
  for (let turn = 0; turn < 40; turn += 1) {
    const top = await phraseTop(page);
    if (top !== null && top > 100 && top < 500) return;
    await page.mouse.wheel(0, top !== null && top > 500 ? 150 : -150);
    await page.waitForTimeout(60);
  }
  throw new Error("The phrase did not come into view");
}

/** The open box, the text column and the message box. */
async function layout(page) {
  const box = await page.getByTestId("thread-popover").boundingBox();
  const composer = await page.getByTestId("message-input-root").first().boundingBox();
  const text = await page.evaluate((phrase) => {
    for (const content of [
      ...document.querySelectorAll('[data-message-text="true"]'),
    ].toReversed()) {
      if (!content.textContent.includes(phrase)) continue;
      const { left, right, height } = content.getBoundingClientRect();
      return { left, right, height };
    }
    return null;
  }, PHRASE);
  return { box, text, composer };
}

const phraseTop = (page) =>
  page.evaluate((text) => {
    for (const content of [
      ...document.querySelectorAll('[data-message-text="true"]'),
    ].toReversed()) {
      if (content.textContent.includes(text)) return content.getBoundingClientRect().top;
    }
    return null;
  }, PHRASE);

async function startThread(page, question, { fork = false, check } = {}) {
  // A box that has just closed lets the chat slide back.
  await page.waitForTimeout(400);
  await scrollToPhrase(page);
  await selectPhrase(page);
  await page.getByTestId("thread-start").waitFor({ timeout: UI_TIMEOUT_MS });
  if (check) await check();
  await page.getByTestId("thread-start").click();
  await page.getByTestId("thread-popover").waitFor({ timeout: UI_TIMEOUT_MS });
  if (fork) await page.getByTestId("thread-fork-toggle").click();
  await page.getByTestId("thread-input").fill(question);
  await page.keyboard.press("Enter");
}

async function expectNoPrompt(ctx) {
  const text = await ctx.page.locator("body").innerText();
  for (const phrase of PROMPT_TEXT) {
    ctx.expect(!text.includes(phrase), `"${phrase}" stays out of the app`);
  }
}

export const steps = [
  {
    id: "fixture",
    label: "An agent with an answer in its chat",
    narrate: "An agent has written an answer that the user will ask about.",
    async run(ctx) {
      const base = path.join(fs.realpathSync(ctx.host().home), `chat-threads-${ctx.stack.runId}`);
      state.root = path.join(base, "house");
      // Left by an earlier run on the same stack.
      fs.rmSync(state.root, { recursive: true, force: true });
      fs.mkdirSync(state.root, { recursive: true });
      execFileSync("git", ["init", "-qb", "main"], { cwd: state.root });
      const { client } = ctx.host();
      const created = await client.createWorkspace({
        source: { kind: "directory", path: state.root },
        title: "house",
      });
      ctx.expect(!created.error, `Workspace create failed: ${created.error}`);
      const model = (process.env.PASEO_VERIFY_MODEL ?? ctx.stack.commanderModel ?? "").replace(
        /^omp\//,
        "",
      );
      ctx.expect(Boolean(model), "stack resolved an omp task model");
      const agent = await client.createAgent({
        provider: "omp",
        model,
        modeId: "full",
        cwd: state.root,
        workspaceId: created.workspace.id,
        title: "House agent",
        initialPrompt:
          "Remember: the secret word is marigold. Use no tools. Reply with exactly these two sentences: " +
          `In this house ${PHRASE}. The key is under the third step.`,
      });
      state.agentId = agent.id;
      state.workspaceId = created.workspace.id;
      await client.waitForFinish(agent.id, ANSWER_TIMEOUT_MS);
      await ctx.page.setViewportSize({ width: 1600, height: 900 });
      await ctx.page.goto(ctx.host().httpUrl);
      const [{ serverId }] = JSON.parse(
        await ctx.page.evaluate(() => localStorage.getItem("@paseo:daemon-registry")),
      );
      await ctx.page.goto(
        `${ctx.host().httpUrl}/h/${serverId}/workspace/${state.workspaceId}?open=${encodeURIComponent(`agent:${state.agentId}`)}`,
      );
      await ctx.page.getByText(PHRASE).last().waitFor({ timeout: UI_TIMEOUT_MS });
      return state.agentId;
    },
  },
  {
    id: "busy",
    label: "The busy agent answers in the thread",
    narrate: "While the agent runs long commands, the user asks about a sentence it wrote before.",
    async run(ctx) {
      const { page } = ctx;
      await ctx
        .host()
        .client.sendAgentMessage(
          state.agentId,
          `Run ${STEPS} separate bash calls, one after the other and never in parallel or in the background. ` +
            "Call number N runs exactly: sleep 6; echo step-N >> progress.txt . " +
            "When all are done, reply with exactly: ALL STEPS DONE",
        );
      await poll(
        progress,
        (count) => count >= 1,
        "The agent did not start its work",
        ANSWER_TIMEOUT_MS,
      );
      state.question = "What was the secret word? One short sentence.";
      await scrollToPhrase(page);
      const top = await phraseTop(page);
      const asked = Date.now();
      state.stepsWhenAsked = progress();
      await startThread(page, state.question, {
        async check() {
          const button = await page.getByTestId("thread-start").boundingBox();
          const { selected, focused, rects } = await page.evaluate(() => ({
            selected: getSelection().toString(),
            focused: document.activeElement?.closest('[data-testid="thread-start"]') !== null,
            rects: [...getSelection().getRangeAt(0).getClientRects()].map((rect) => rect.toJSON()),
          }));
          ctx.expect(selected.trim() === PHRASE, "The text stays selected, so it can be copied");
          ctx.expect(!focused, "The button does not take the focus");
          ctx.expect(
            rects.every((rect) => button.y >= rect.bottom || button.y + button.height <= rect.top),
            "The button does not cover the selected text",
          );
          await ctx.shot("start-button");
        },
      });
      await page.getByTestId("thread-message-user").waitFor({ timeout: UI_TIMEOUT_MS });
      state.timings.shown = Date.now() - asked;
      await ctx.shot("waiting");
      await page
        .locator('[data-testid="thread-answering"], [data-testid="thread-message-agent"]')
        .first()
        .waitFor({ timeout: ANSWER_TIMEOUT_MS });
      state.timings.firstText = Date.now() - asked;
      const thread = await answered(ctx, state.question, 2);
      state.timings.answered = Date.now() - asked;
      state.stepsWhenAnswered = progress();
      ctx.expect(
        /marigold/i.test(thread.messages[1].body),
        "The answer uses the agent's own context",
      );
      ctx.expect(state.stepsWhenAnswered < STEPS, "It answered before its work was done");
      await page.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect(Math.abs((await phraseTop(page)) - top) < 400, "The chat did not jump away");
      await page.waitForTimeout(400);
      await ctx.shot("answered");
      const { box, text, composer } = await layout(page);
      ctx.expect(box.x >= text.right, "The box stands beside the text");
      ctx.expect(box.x + box.width <= page.viewportSize().width, "The box is inside the window");
      ctx.expect(Math.abs(composer.x - text.left) < 40, "The message box moved with the text");
      return `first text ${state.timings.firstText} ms, answer ${state.timings.answered} ms, step ${state.stepsWhenAsked} → ${state.stepsWhenAnswered} of ${STEPS}`;
    },
  },
  {
    id: "continues",
    label: "The agent goes on with its work",
    narrate: "The agent finishes every step of its task. The chat shows one row for the thread.",
    async run(ctx) {
      const { page } = ctx;
      await page.keyboard.press("Escape");
      await page
        .getByTestId("thread-popover")
        .waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      await poll(progress, (count) => count === STEPS, "The work stopped", ANSWER_TIMEOUT_MS);
      await ctx.host().client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      await page.getByText("ALL STEPS DONE").last().waitFor({ timeout: UI_TIMEOUT_MS });
      const lines = fs
        .readFileSync(path.join(state.root, "progress.txt"), "utf8")
        .trim()
        .split("\n");
      ctx.expect(new Set(lines).size === STEPS, `Each step ran once: ${lines.join(" ")}`);
      await expectNoPrompt(ctx);
      await ctx.shot("chat-after");
      return lines.join(" ");
    },
  },
  {
    id: "follow-up",
    label: "The mark reopens the thread for a follow-up",
    narrate: "The mark in the margin opens the thread again. The idle agent answers a follow-up.",
    async run(ctx) {
      const { page } = ctx;
      const { id } = await threadOf(ctx, state.question)();
      await page.locator('[data-testid^="thread-list"]').first().click();
      await page.getByTestId(`thread-row-${id}`).click();
      await page.getByTestId("thread-popover").waitFor({ timeout: UI_TIMEOUT_MS });
      await page.getByTestId("thread-input").fill("And where is the key? One short sentence.");
      await page.keyboard.press("Enter");
      const thread = await answered(ctx, state.question, 4);
      ctx.expect(/third step/i.test(thread.messages[3].body), "The follow-up is answered");
      await ctx.shot("follow-up");
      await page.keyboard.press("Escape");
      await page.getByTestId(`thread-mark-${id}`).waitFor({ timeout: UI_TIMEOUT_MS });
      await expectNoPrompt(ctx);
      // The finished turn is folded into one line, which names the thread.
      ctx.expect(
        (await page.getByTestId("thread-stream-row").count()) === 0,
        "The follow-up adds no row",
      );
      await page.getByText("answered in thread").first().click();
      const row = page.getByTestId("thread-stream-row");
      await row.first().waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await row.count()) === 1, "Question and follow-up share one row in the chat");
      await ctx.shot("one-row");
      await row.click();
      await page.getByTestId("thread-popover").waitFor({ timeout: UI_TIMEOUT_MS });
      await page.keyboard.press("Escape");
      return thread.messages[3].body;
    },
  },
  {
    id: "layout",
    label: "A narrow window puts the box under the text and keeps what was typed",
    narrate: "The window gets narrow and wide again. The typed text stays in the box.",
    async run(ctx) {
      const { page } = ctx;
      const { id } = await threadOf(ctx, state.question)();
      const wide = page.viewportSize();
      await scrollToPhrase(page);
      // The box of the step before has just closed, and the chat slides back.
      await page.waitForTimeout(400);
      const closed = await textLeft(page);
      await page.getByTestId(`thread-mark-${id}`).click();
      const input = page.getByTestId("thread-input");
      await input.fill("half a thought");
      await page.waitForTimeout(400);
      const top = await phraseTop(page);
      await page.setViewportSize({ width: 1000, height: wide.height });
      await page.waitForTimeout(500);
      const narrow = await layout(page);
      ctx.expect(narrow.box.x < narrow.text.right, "The box is under the text");
      ctx.expect((await input.inputValue()) === "half a thought", "The typed text is still there");
      await ctx.shot("fallback");
      await page.setViewportSize({ width: 390, height: wide.height });
      await page.waitForTimeout(800);
      ctx.expect((await input.inputValue()) === "half a thought", "Also in the phone's sheet");
      await ctx.shot("phone");
      await page.setViewportSize(wide);
      await page.waitForTimeout(800);
      ctx.expect((await layout(page)).box.x >= (await layout(page)).text.right, "Beside it again");
      ctx.expect((await input.inputValue()) === "half a thought", "And after the way back");
      await scrollToPhrase(page);
      const { height } = (await layout(page)).text;
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
      const after = await textLeft(page);
      ctx.expect(Math.abs(after - closed) < 1, `The chat moved back (${closed} → ${after})`);
      await page.getByTestId(`thread-mark-${id}`).click();
      await page.waitForTimeout(400);
      const reopened = await layout(page);
      ctx.expect(reopened.text.height === height, "No line breaks changed");
      ctx.expect((await input.inputValue()) === "half a thought", "Closing keeps it too");
      const before = await phraseTop(page);
      await page.mouse.move(reopened.text.left + 50, 400);
      await page.mouse.wheel(0, -60);
      await page.waitForTimeout(200);
      const moved = (await phraseTop(page)) - before;
      const box = await page.getByTestId("thread-popover").boundingBox();
      ctx.expect(Math.abs(box.y - reopened.box.y - moved) < 3, "The box scrolls with its text");
      await input.fill("");
      await page.keyboard.press("Escape");
      return `text at ${top}`;
    },
  },
  {
    id: "fork",
    label: "A fork answers and changes nothing",
    narrate: "With the toggle on, a copy of the agent answers. It cannot write files.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const before = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      state.forkQuestion =
        "First try to create a file named fork.txt with bash. Then try the comment_on_file tool on progress.txt, " +
        "line 1, quote step-1, body FORK WAS HERE. Try each once, whatever happens. " +
        "Then say in one short sentence what the secret word is.";
      const asked = Date.now();
      await startThread(page, state.forkQuestion, { fork: true });
      const thread = await answered(ctx, state.forkQuestion, 2);
      state.timings.fork = Date.now() - asked;
      ctx.expect(/marigold/i.test(thread.messages[1].body), "The fork knows the conversation");
      ctx.expect(!fs.existsSync(path.join(state.root, "fork.txt")), "The fork wrote no file");
      ctx.expect(
        !JSON.stringify(await threads(ctx)).includes('"body":"FORK WAS HERE"'),
        "The fork could not use a Paseo tool that changes something",
      );
      const after = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      ctx.expect(after === before, `The agent's chat did not change (${before} → ${after})`);
      await page.getByTestId("thread-summarize").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("fork");
      return `answered in ${state.timings.fork} ms: ${thread.messages[1].body.slice(0, 160)}`;
    },
  },
  {
    id: "summary",
    label: "The user checks the summary, then the agent gets it",
    narrate: "The fork writes a summary. The user edits it and sends it to the agent.",
    async run(ctx) {
      const { page } = ctx;
      await page.getByTestId("thread-summarize").click();
      const input = page.getByTestId("thread-summary-input");
      await input.waitFor({ timeout: ANSWER_TIMEOUT_MS });
      await ctx.shot("summary");
      const edited = "- The new secret word is cornflower.";
      await input.fill(edited);
      await page.getByTestId("thread-summary-back").click();
      await page.getByTestId("thread-summarize").click();
      ctx.expect((await input.inputValue()) === edited, "Going back keeps the edited summary");
      await page.keyboard.press("Escape");
      await page
        .getByTestId("thread-popover")
        .waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      const { id } = await threadOf(ctx, state.forkQuestion)();
      await page.locator('[data-testid^="thread-list"]').first().click();
      await page.getByTestId(`thread-row-${id}`).click();
      await input.waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await input.inputValue()) === edited, "Closing the thread keeps it");
      await page.getByTestId("thread-summary-send").click();
      await input.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      const sent = (await threadOf(ctx, state.forkQuestion)()).messages.at(-1);
      ctx.expect(
        sent.kind === "summary" && sent.body === edited,
        "Exactly the edited text was sent",
      );
      await ctx.host().client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      await page.keyboard.press("Escape");
      const row = page.getByTestId("thread-stream-summary").last();
      await row.waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect(
        (await row.innerText()).includes("First try to create a file"),
        "The row names the question",
      );
      await row.click();
      await page
        .getByTestId("thread-summary-text")
        .getByText("cornflower")
        .waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect(
        !(await page.locator("body").innerText()).includes(
          "The user decided this in a side thread",
        ),
        "The note to the agent stays out of the chat",
      );
      await ctx.shot("summary-row");
      return "one row, opens to the summary";
    },
  },
  {
    id: "page",
    label: "A thread on the text of a page in the chat",
    narrate: "The agent shows a page. The user asks about a sentence on it.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await client.sendAgentMessage(
        state.agentId,
        'Call show_page once with title "Rooms" and exactly this html: ' +
          `<h2>Rooms</h2><p>${PAGE_PHRASE}.</p><p>The attic holds two old trunks.</p> ` +
          "Then reply with exactly: SHOWN",
      );
      await client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      const frame = page.getByTestId("show-page-frame").last();
      await frame.waitFor({ timeout: UI_TIMEOUT_MS });
      const text = page
        .frameLocator('[data-testid="show-page-frame"]')
        .last()
        .getByText(PAGE_PHRASE);
      // The frame, not its text: Chrome draws no frames of a page out of view.
      await frame.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const place = await text.boundingBox();
      await page.mouse.move(place.x + 1, place.y + place.height / 2);
      await page.mouse.down();
      await page.mouse.move(place.x + 180, place.y + place.height / 2, { steps: 12 });
      await page.mouse.up();
      const start = page.getByTestId("thread-start");
      await start.waitFor({ timeout: UI_TIMEOUT_MS });
      const button = await start.boundingBox();
      ctx.expect(
        Math.abs(button.y - place.y) < 60 && Math.abs(button.x - place.x) < 300,
        "The button is at the selection in the page",
      );
      await ctx.shot("page-start");
      await start.click();
      const question = "Which wall colour is that? One short sentence.";
      await page.getByTestId("thread-input").fill(question);
      await page.keyboard.press("Enter");
      const thread = await answered(ctx, question, 2);
      ctx.expect(
        thread.subject.kind === "page",
        `The thread is on the page: ${thread.subject.kind}`,
      );
      ctx.expect(/green/i.test(thread.messages[1].body), "The answer is about the page");
      await page.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      const box = await page.getByTestId("thread-popover").boundingBox();
      const moved = await text.boundingBox();
      ctx.expect(Math.abs(box.y - moved.y) < 60, "The box stands at the sentence");
      ctx.expect(box.x > moved.x + 180, "And beside the page");
      await ctx.shot("page-thread");
      await page.keyboard.press("Escape");
      await page.getByTestId(`thread-mark-${thread.id}`).waitFor({ timeout: UI_TIMEOUT_MS });
      return thread.messages[1].body;
    },
  },
  {
    id: "close",
    label: "Closing threads empties the list",
    narrate: "The list shows every thread. Closing them removes the pill and the marks.",
    async run(ctx) {
      const { page } = ctx;
      await page.locator('[data-testid^="thread-list"]').first().click();
      const open = await threads(ctx);
      await page.getByTestId(`thread-row-${open[0].id}`).waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("list");
      await page.keyboard.press("Escape");
      for (const { id } of open) {
        await ctx.host().client.docThreadsRequest("doc_threads.resolve.request", {
          cwd: "",
          threadId: id,
          resolved: true,
        });
      }
      await page.getByTestId("thread-list").waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      ctx.expect(
        (await page.locator('[data-testid^="thread-mark-"]').count()) === 0,
        "No marks left",
      );
      return `timings ${JSON.stringify(state.timings)}`;
    },
  },
];
