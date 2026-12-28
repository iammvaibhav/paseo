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
    "chat shows one row and never the prompt, follow-ups, list and close; several open threads stand beside " +
    "their text and follow the reader; a long one and one on a file fit the window; a fork answers without " +
    "touching the agent or its files, and its summary reaches the agent once the user sends it.",
};

const UI_TIMEOUT_MS = 20_000;
const ANSWER_TIMEOUT_MS = 180_000;
const STEPS = 8;
const ROOMS = 30;
const room = (number) => `Room ${number} of the house`;
// Also in the prompt that asks for it; the check means the agent's answer, which is the last.
const PHRASE = "the blue lantern hangs above the north door";
const PAGE_PHRASE = "The kitchen walls are painted sage green";
// Sentences of the daemon's prompt to the agent. None of it may be on screen.
const PROMPT_TEXT = [
  "reply_to_thread",
  "side thread and reads the answer there",
  "branched off at this point",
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

/** The active thread: in the margin, or under its text in a narrow window. */
const openBox = (page) =>
  page.locator('[data-thread-frame="active"], [data-testid="thread-popover"]');

/** The boxes in the margin from top to bottom, each with the place of the text it is about. */
const marginBoxes = (page) =>
  page.evaluate(() => {
    const texts = [...document.querySelectorAll('[data-message-text="true"]')].toReversed();
    const topOf = (quote) => {
      for (const content of texts) {
        const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const start = node.data.indexOf(quote);
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + quote.length);
          return range.getBoundingClientRect().top;
        }
      }
      return null;
    };
    return [...document.querySelectorAll("[data-thread-frame]")]
      .filter((frame) => frame.style.opacity !== "0")
      .map((frame) => {
        const quote = frame.querySelector('[data-testid="thread-quote"]');
        const { top, bottom } = frame.getBoundingClientRect();
        return {
          quote: quote.innerText.trim(),
          isActive: frame.dataset.threadFrame === "active",
          top,
          bottom,
          fromText: Math.round(
            quote.getBoundingClientRect().top - (topOf(quote.innerText.trim()) ?? Number.NaN),
          ),
        };
      })
      .sort((a, b) => a.top - b.top);
  });

const BOX_GAP = 8;
/** The quote's line and the text's line are not equally high. */
const BESIDE = 6;

/** Waits for the boxes to stop sliding, and checks the arrangement that always holds. */
async function expectMargin(ctx, quotes, active) {
  const { page } = ctx;
  await poll(
    () => marginBoxes(page),
    (boxes) => boxes.find((box) => box.isActive)?.quote === active,
    `"${active}" did not become the active thread`,
    5_000,
  );
  // An answer that comes in meanwhile makes them slide again.
  let last = "";
  const boxes = await poll(
    async () => {
      await page.waitForTimeout(400);
      return marginBoxes(page);
    },
    (now) => {
      const isStill = JSON.stringify(now) === last;
      last = JSON.stringify(now);
      return isStill;
    },
    "the threads did not stop sliding",
    10_000,
  );
  const shown = JSON.stringify(boxes);
  ctx.expect(
    boxes.map((box) => box.quote).join("|") === quotes.join("|"),
    `The open threads stand in the order of their text (${quotes.join(", ")}): ${shown}`,
  );
  const at = boxes.findIndex((box) => box.isActive);
  boxes.forEach((box, index) => {
    const isBeside = Math.abs(box.fromText) <= BESIDE;
    if (index === at) {
      ctx.expect(isBeside, `The active thread is exactly beside its text: ${shown}`);
      return;
    }
    const isPushed =
      index < at
        ? Math.abs(boxes[index + 1].top - box.bottom - BOX_GAP) <= 1
        : Math.abs(box.top - boxes[index - 1].bottom - BOX_GAP) <= 1;
    ctx.expect(
      isBeside || isPushed,
      `"${box.quote}" is away from its text only where its neighbour needs the room: ${shown}`,
    );
  });
  for (const [index, box] of boxes.slice(1).entries()) {
    ctx.expect(box.top >= boxes[index].bottom, `No box covers another: ${shown}`);
  }
  return boxes;
}

/** How far the boxes and the chat move, frame by frame. */
const watchMovement = (page, ms) =>
  page.evaluate(async (duration) => {
    const scroller = document.querySelector('[data-testid="agent-chat-scroll"]');
    const read = () => ({
      scrollTop: scroller.scrollTop,
      tops: [...document.querySelectorAll("[data-thread-frame]")].map(
        (frame) => frame.getBoundingClientRect().top,
      ),
      height: document.querySelector('[data-thread-frame="active"]').offsetHeight,
    });
    const first = read();
    let last = first;
    let mostChat = 0;
    let mostActiveAndBefore = 0;
    const at = [...document.querySelectorAll("[data-thread-frame]")].findIndex(
      (frame) => frame.dataset.threadFrame === "active",
    );
    for (const end = performance.now() + duration; performance.now() < end; ) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = read();
      mostChat = Math.max(mostChat, Math.abs(now.scrollTop - first.scrollTop));
      mostActiveAndBefore = Math.max(mostActiveAndBefore, Math.abs(now.tops[at] - first.tops[at]));
      last = now;
    }
    return { mostChat, mostActiveAndBefore, grew: last.height - first.height };
  }, ms);

/** The box, header and reply field included, inside the visible chat. */
async function expectFits(ctx, label) {
  const { page } = ctx;
  await page.waitForTimeout(500);
  const chat = await page.getByTestId("agent-chat-scroll").first().boundingBox();
  const header = await openBox(page).getByTestId("thread-quote").boundingBox();
  const field = await openBox(page).getByTestId("thread-input").boundingBox();
  const shown = JSON.stringify({ chat, header, field });
  ctx.expect(header.y >= chat.y, `${label}: the header is in view: ${shown}`);
  ctx.expect(
    field.y + field.height <= chat.y + chat.height,
    `${label}: the reply field is in view: ${shown}`,
  );
}

/** A message of two lines: Shift+Enter breaks the line, Enter sends. */
async function sendTwoLines(page, field, [first, second]) {
  await field.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type(second);
  await page.keyboard.press("Enter");
}

/**
 * Drags over the phrase with the mouse, which also takes the focus from the message box. An open
 * thread stays open where it stands beside the text.
 */
async function selectPhrase(page, phrase = PHRASE, release = () => page.mouse.up()) {
  // The chat still glides for a moment after the wheel stopped.
  let top;
  await poll(
    async () => {
      const last = top;
      top = await phraseTop(page, phrase);
      return top !== null && top === last;
    },
    Boolean,
    `"${phrase}" does not come to rest`,
    5_000,
  );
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
  }, phrase);
  if (!rects?.length) throw new Error(`"${phrase}" is not in the chat`);
  const [first, last] = [rects[0], rects.at(-1)];
  await page.mouse.move(first.left + 1, first.top + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(last.right - 1, last.top + last.height / 2, { steps: 12 });
  if (await page.getByTestId("thread-start").isVisible()) {
    throw new Error("The button showed before the drag ended");
  }
  return release();
}

const PHRASE_CLICK = { x: 40, y: 8 };

/** From the release of the mouse button until the start button shows, in milliseconds. */
async function startButtonDelay(page) {
  await page.evaluate(() => {
    globalThis.shownAt = new Promise((resolve) => {
      setTimeout(() => resolve(Infinity), 5_000);
      const look = () => {
        const button = document.querySelector('[data-testid="thread-start"]');
        if (button?.checkVisibility({ visibilityProperty: true })) resolve(Date.now());
        else requestAnimationFrame(look);
      };
      look();
    });
  });
  const released = Date.now();
  await page.mouse.up();
  return (await page.evaluate(() => globalThis.shownAt)) - released;
}

/** Scrolls up to it, as a reader does. The chat then stops following the agent. */
async function scrollToPhrase(page, phrase = PHRASE) {
  await page.mouse.move(800, 400);
  for (let turn = 0; turn < 80; turn += 1) {
    const top = await phraseTop(page, phrase);
    if (top !== null && top > 100 && top < 500) return;
    await page.mouse.wheel(0, top !== null && top > 500 ? 150 : -150);
    await page.waitForTimeout(60);
  }
  throw new Error("The phrase did not come into view");
}

/** The open box, the text column and the message box. */
async function layout(page) {
  const box = await openBox(page).boundingBox();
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

const phraseTop = (page, phrase = PHRASE) =>
  page.evaluate((text) => {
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
        return range.getBoundingClientRect().top;
      }
    }
    return null;
  }, phrase);

async function startThread(page, question, { fork = false, check } = {}) {
  // A box that has just closed lets the chat slide back.
  await page.waitForTimeout(400);
  await scrollToPhrase(page);
  // At its end the chat follows the agent, and the text would move under the mouse.
  await page.mouse.wheel(0, -100);
  await page.waitForTimeout(200);
  await selectPhrase(page);
  await page.getByTestId("thread-start").waitFor({ timeout: UI_TIMEOUT_MS });
  if (check) await check();
  await page.getByTestId("thread-start").click();
  await openBox(page).waitFor({ timeout: UI_TIMEOUT_MS });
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
      const registry = await ctx.page.waitForFunction(() =>
        localStorage.getItem("@paseo:daemon-registry"),
      );
      const [{ serverId }] = JSON.parse(await registry.jsonValue());
      state.url = `${ctx.host().httpUrl}/h/${serverId}/workspace/${state.workspaceId}?open=${encodeURIComponent(`agent:${state.agentId}`)}`;
      await ctx.page.goto(state.url);
      await ctx.page.getByText(PHRASE).last().waitFor({ timeout: UI_TIMEOUT_MS });
      return state.agentId;
    },
  },
  {
    id: "at-once",
    label: "Tab starts a thread the moment text is selected",
    narrate: "The user selects text and presses Tab at once. The button does not have to show.",
    async run(ctx) {
      const { page } = ctx;
      await page.waitForTimeout(1_000);
      const expectOpen = async (how) => {
        await openBox(page)
          .waitFor({ timeout: 2_000 })
          .catch(() => {});
        ctx.expect(
          await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"),
          `${how}, then Tab: the cursor is in the thread's field`,
        );
        const quote = await openBox(page).getByTestId("thread-quote").innerText();
        await page.keyboard.press("Escape");
        await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
        await page.waitForTimeout(400);
        return quote.trim();
      };
      const text = page.getByText(PHRASE).last();
      await selectPhrase(page);
      await page.keyboard.press("Tab");
      ctx.expect((await expectOpen("A drag")) === PHRASE, "The dragged text is quoted");
      await text.click({ clickCount: 2, position: PHRASE_CLICK });
      await page.keyboard.press("Tab");
      const word = await expectOpen("A double click");
      ctx.expect(!word.includes(" "), `A double click quotes a word: ${word}`);
      await text.click({ clickCount: 3, position: PHRASE_CLICK });
      await page.keyboard.press("Tab");
      ctx.expect((await expectOpen("A triple click")).includes(PHRASE), "The paragraph is quoted");
      await text.click({ clickCount: 2, position: PHRASE_CLICK });
      await page.keyboard.down("Shift");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      // No button follows the selection while Shift is held.
      await page.getByTestId("thread-start").waitFor({ state: "detached", timeout: 2_000 });
      await page.keyboard.up("Shift");
      await page.keyboard.press("Tab");
      ctx.expect((await expectOpen("Shift and arrows")).length > word.length, "Longer by the keys");
      const delay = await selectPhrase(page, PHRASE, () => startButtonDelay(page));
      ctx.expect(delay < 100, `The button shows at once: ${delay} ms`);
      await text.click({ position: PHRASE_CLICK });
      await page.getByTestId("thread-start").waitFor({ state: "detached", timeout: 2_000 });
      await page.keyboard.press("Tab");
      ctx.expect((await openBox(page).count()) === 0, "Without a selection Tab starts nothing");
      return `the button shows after ${delay} ms`;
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
      await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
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
      await openBox(page).waitFor({ timeout: UI_TIMEOUT_MS });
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
      await openBox(page).waitFor({ timeout: UI_TIMEOUT_MS });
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
      const box = await openBox(page).boundingBox();
      ctx.expect(Math.abs(box.y - reopened.box.y - moved) < 3, "The box scrolls with its text");
      await input.fill("");
      await page.keyboard.press("Escape");
      return `text at ${top}`;
    },
  },
  {
    id: "several",
    label: "Several threads stand open beside their text",
    narrate: "Three threads on neighbouring lines are open at once, each beside its own text.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await client.sendAgentMessage(
        state.agentId,
        `Use no tools. Reply with exactly ${ROOMS} numbered paragraphs and nothing else. Paragraph N is: ` +
          "**N.** Room N of the house has N windows, a wooden floor that was polished last spring, and a lamp " +
          "beside the door that is switched on every evening at seven.",
      );
      await client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      await page.getByText(room(ROOMS)).last().waitFor({ timeout: UI_TIMEOUT_MS });
      const begin = async (number, lines) => {
        await selectPhrase(page, room(number));
        const start = page.getByTestId("thread-start");
        await start.waitFor({ timeout: UI_TIMEOUT_MS });
        const button = await start.boundingBox();
        for (const box of await marginBoxes(page)) {
          const frame = await openBox(page).boundingBox();
          ctx.expect(
            button.x + button.width <= frame.x ||
              button.y >= box.bottom ||
              button.y + button.height <= box.top,
            "The button is not on an open thread",
          );
        }
        if (number === 5) await ctx.shot("another-start");
        await start.click();
        await openBox(page).waitFor({ timeout: UI_TIMEOUT_MS });
        // Without a click in the field: a new thread has the cursor.
        await page.waitForTimeout(200);
        await page.keyboard.type(lines[0]);
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type(lines[1]);
        await page.keyboard.press("Enter");
        return lines.join("\n");
      };
      await scrollToPhrase(page, room(4));
      const left = await textLeft(page);
      const questions = {};
      for (const number of [3, 5, 4]) {
        // At once after the one before was sent, while the agent still answers it.
        questions[number] = await begin(number, [`Reply with exactly: ok ${number}`, "No more."]);
      }
      const all = [room(3), room(4), room(5)];
      await expectMargin(ctx, all, room(4));
      ctx.expect(left !== (await textLeft(page)), "The chat moved aside for the boxes");
      const aside = await textLeft(page);
      for (const question of Object.values(questions)) await answered(ctx, question, 2);
      state.roomThreads = {};
      for (const [number, question] of Object.entries(questions)) {
        state.roomThreads[number] = (await threadOf(ctx, question)()).id;
      }
      await expectMargin(ctx, all, room(4));
      await ctx.shot("several");

      // Another becomes active: the others make room.
      await page
        .locator("[data-thread-frame]", { hasText: room(5) })
        .getByTestId("thread-quote")
        .click();
      await expectMargin(ctx, all, room(5));
      // Put away: those it held off go back to their own text.
      await page.keyboard.press("Escape");
      const two = await expectMargin(ctx, [room(3), room(4)], room(4));
      ctx.expect(two.length === 2, "Escape puts the active thread away");
      await openBox(page).getByTestId("thread-minimise").click();
      const [alone] = await expectMargin(ctx, [room(3)], room(3));
      ctx.expect(Math.abs(alone.fromText) <= BESIDE, "The last one is back beside its text");
      await ctx.shot("slid-back");

      // The marks bring them back, and Escape works at once, wherever the cursor is.
      const mark = (number) => page.getByTestId(`thread-mark-${state.roomThreads[number]}`);
      await mark(5).click();
      await expectMargin(ctx, [room(3), room(5)], room(5));
      await page.evaluate(() => document.activeElement.blur());
      await page.keyboard.press("Escape");
      await expectMargin(ctx, [room(3)], room(3));
      await mark(4).click();
      await mark(5).click();
      await expectMargin(ctx, all, room(5));
      // Done is not put away: the mark goes with it.
      const { id } = await client
        .docThreadsRequest("doc_threads.create.request", {
          cwd: "",
          agentId: state.agentId,
          subject: (await threads(ctx)).find((thread) => thread.id === state.roomThreads[5])
            .subject,
          anchor: { startLine: 1, endLine: 1, quote: room(6) },
          body: "Never sent",
          send: false,
        })
        .then(({ thread }) => thread);
      await page.getByTestId(`thread-mark-${id}`).click();
      await expectMargin(ctx, [...all, room(6)], room(6));
      await openBox(page).getByTestId("thread-close").click();
      await expectMargin(ctx, all, room(5));
      ctx.expect((await page.getByTestId(`thread-mark-${id}`).count()) === 0, "Done has no mark");
      ctx.expect((await textLeft(page)) === aside, "The chat moved aside once and stays there");
      return Object.values(state.roomThreads).join(" ");
    },
  },
  {
    id: "scrolling",
    label: "Threads scroll with the chat, and the one the reader is at is active",
    narrate:
      "Scrolling moves the boxes with their text. The thread nearest to the text being read stands exactly beside it.",
    async run(ctx) {
      const { page } = ctx;
      const all = [room(3), room(4), room(5)];
      // A reply being typed keeps its thread active, however far the reader scrolls.
      await openBox(page).getByTestId("thread-input").fill("half a reply");
      const before = await marginBoxes(page);
      const top = await phraseTop(page, room(3));
      await page.mouse.move(800, 400);
      await page.mouse.wheel(0, 150);
      await page.waitForTimeout(400);
      const by = (await phraseTop(page, room(3))) - top;
      const after = await marginBoxes(page);
      ctx.expect(by < -50, `The chat scrolled by ${by}`);
      ctx.expect(
        after.every((box, index) => Math.abs(box.top - before[index].top - by) <= 2),
        `The boxes scroll with the chat: ${by} ${JSON.stringify([before, after])}`,
      );
      await page.mouse.wheel(0, 1500);
      await page.waitForTimeout(400);
      const away = await marginBoxes(page);
      ctx.expect(
        away.every((box) => box.bottom < 80) && away.length === 3,
        `No box waits at the edge for a text that is gone: ${JSON.stringify(away)}`,
      );
      await scrollToPhrase(page, room(4));
      await expectMargin(ctx, all, room(5));

      // The reader scrolls down through the lines: each thread has its turn.
      await openBox(page).getByTestId("thread-input").fill("");
      await page.mouse.move(800, 400);
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(400);
      const turns = [];
      for (let step = 0; step < 60; step += 1) {
        const active = (await marginBoxes(page)).find((box) => box.isActive)?.quote;
        if (active !== turns.at(-1)) turns.push(active);
        await page.mouse.wheel(0, 20);
        await page.waitForTimeout(40);
      }
      ctx.expect(turns.join("|") === all.join("|"), `Each has its turn: ${turns.join(", ")}`);

      // An answer that is being written moves nothing but what is under it.
      await scrollToPhrase(page, room(4));
      await page
        .locator("[data-thread-frame]", { hasText: room(4) })
        .getByTestId("thread-input")
        .click();
      await expectMargin(ctx, all, room(4));
      const question = "Write 60 short numbered lines about lamps, using no tools.";
      await page.keyboard.type(question);
      await page.keyboard.press("Enter");
      await openBox(page).getByTestId("thread-answering").waitFor({ timeout: ANSWER_TIMEOUT_MS });
      const moved = await watchMovement(page, 5_000);
      ctx.expect(moved.grew > 20, `The box grew while it was watched: ${JSON.stringify(moved)}`);
      ctx.expect(
        moved.mostChat <= 1 && moved.mostActiveAndBefore <= 1,
        `Neither the chat nor the box jumps: ${JSON.stringify(moved)}`,
      );
      await ctx.host().client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      await expectMargin(ctx, all, room(4));
      await ctx.shot("long-answer");
      return `turns ${turns.join(", ")}; ${JSON.stringify(moved)}`;
    },
  },
  {
    id: "far",
    label: "A long thread opened from the list fits the window; everything survives a restart",
    narrate: "The list opens a long thread from far away. Its header and reply field stay in view.",
    async run(ctx) {
      const { page } = ctx;
      const id = state.roomThreads[4];
      const open = async () => {
        await page.locator('[data-testid^="thread-list"]').first().click();
        await page.getByTestId(`thread-row-${id}`).click();
      };
      await page.keyboard.press("Escape");
      await expectMargin(
        ctx,
        [room(3), room(5)],
        (await marginBoxes(page)).find((b) => b.isActive).quote,
      );
      await page.mouse.move(800, 400);
      await page.mouse.wheel(0, 6_000);
      await page.waitForTimeout(500);
      await open();
      await expectMargin(ctx, [room(3), room(4), room(5)], room(4));
      await expectFits(ctx, "Opened from far away");
      await ctx.shot("from-list");
      const wide = page.viewportSize();
      await page.setViewportSize({ width: wide.width, height: 480 });
      await expectFits(ctx, "In a low window");
      await ctx.shot("low-window");
      await page.setViewportSize(wide);
      await page.waitForTimeout(400);

      // Opened from the list, with nothing clicked since.
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
      ctx.expect(
        !(await marginBoxes(page)).some((box) => box.quote === room(4)),
        "Escape puts it away at once",
      );
      await open();
      await expectMargin(ctx, [room(3), room(4), room(5)], room(4));
      await openBox(page).getByTestId("thread-input").fill("typed before the restart");
      await page
        .locator("[data-thread-frame]", { hasText: room(3) })
        .getByTestId("thread-input")
        .fill("another one");
      await page.waitForTimeout(400);
      await page.reload();
      await page.getByText(room(ROOMS)).last().waitFor({ timeout: UI_TIMEOUT_MS });
      await scrollToPhrase(page, room(4));
      const boxes = await marginBoxes(page);
      ctx.expect(boxes.length === 3, `The open threads are open again: ${JSON.stringify(boxes)}`);
      for (const [number, text] of [
        [4, "typed before the restart"],
        [3, "another one"],
      ]) {
        const input = page
          .locator("[data-thread-frame]", { hasText: room(number) })
          .getByTestId("thread-input");
        ctx.expect((await input.inputValue()) === text, `"${text}" is still there`);
        await input.fill("");
      }

      // Text in a box is text of no message.
      const answer = page
        .locator("[data-thread-frame]", { hasText: room(4) })
        .getByTestId("thread-message-agent")
        .last();
      await page
        .locator("[data-thread-frame]", { hasText: room(4) })
        .getByTestId("thread-quote")
        .click();
      await page.waitForTimeout(400);
      const box = await openBox(page).boundingBox();
      await answer.scrollIntoViewIfNeeded();
      await page.mouse.move(box.x + 50, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 130, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(500);
      const selected = await page.evaluate(() => getSelection().toString());
      ctx.expect(selected.length > 3, `Text in the box is selected: ${selected}`);
      ctx.expect(!(await page.getByTestId("thread-start").isVisible()), "It offers no thread");
      for (let count = 3; count > 0; count -= 1) {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(400);
      }
      ctx.expect((await marginBoxes(page)).length === 0, "Escape put them all away, one by one");
      return "fits at 900 and 480 pixels";
    },
  },
  {
    id: "file",
    label: "A thread on a file opens in the chat and leads to its line",
    narrate: "A thread on a file has no text in the chat. Its box still fits, and names the file.",
    async run(ctx) {
      const { page } = ctx;
      const lines = Array.from({ length: 80 }, (_, index) => `const lamp${index + 1} = ${index};`);
      fs.writeFileSync(path.join(state.root, "lamps.ts"), `${lines.join("\n")}\n`);
      const body = "Write 60 short numbered lines about this line, using no tools.";
      const { thread } = await ctx.host().client.docThreadsRequest("doc_threads.create.request", {
        cwd: state.root,
        agentId: state.agentId,
        path: "lamps.ts",
        anchor: { startLine: 60, endLine: 60, quote: lines[59] },
        body,
        send: true,
      });
      await ctx.host().client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      const wide = page.viewportSize();
      for (const height of [900, 480]) {
        await page.setViewportSize({ width: wide.width, height });
        await page.waitForTimeout(400);
        await page.locator('[data-testid^="thread-list"]').first().click();
        await page.getByTestId(`thread-row-${thread.id}`).click();
        await openBox(page).waitFor({ timeout: UI_TIMEOUT_MS });
        await expectFits(ctx, `A thread on a file at ${height}`);
        await ctx.shot(`file-${height}`);
        await page.keyboard.press("Escape");
        await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      }
      await page.setViewportSize(wide);
      await page.locator('[data-testid^="thread-list"]').first().click();
      await page.getByTestId(`thread-row-${thread.id}`).click();
      const link = openBox(page).getByTestId("thread-open-file");
      ctx.expect(
        (await link.innerText()).includes("lamps.ts:60"),
        "The header names file and line",
      );
      await link.click();
      const card = page.getByTestId(`file-thread-${thread.id}`);
      await card.waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(500);
      ctx.expect(await card.isVisible(), "The file is open at the thread");
      await ctx.shot("file-opened");
      const reply = ["Reply with exactly: ok file", "No more."];
      await sendTwoLines(page, card.getByTestId("thread-input"), reply);
      const { messages } = await poll(
        async () =>
          (
            await ctx.host().client.docThreadsRequest("doc_threads.list.request", {
              cwd: state.root,
              path: "lamps.ts",
            })
          ).threads[0],
        (current) => current.messages.length === 4,
        "No answer to the reply on the file",
        ANSWER_TIMEOUT_MS,
      );
      ctx.expect(messages[2].body === reply.join("\n"), `Two lines were sent: ${messages[2].body}`);
      await ctx.host().client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      await page.goto(state.url);
      await page.getByText(room(ROOMS)).last().waitFor({ timeout: UI_TIMEOUT_MS });
      return "lamps.ts:60";
    },
  },
  {
    id: "grid",
    label: "A thread opens in the agent grid, and leaves with it",
    narrate: "In the narrow tile of the agent grid the box is under the text.",
    async run(ctx) {
      const { page } = ctx;
      await page.getByTestId("sidebar-mission-control").click();
      const row = page.getByTestId("thread-stream-row").filter({ hasText: "lamps.ts:60" });
      await row.last().waitFor({ timeout: UI_TIMEOUT_MS });
      await row.last().click();
      const box = page.getByTestId("thread-popover");
      await box.waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(400);
      await ctx.shot("grid");
      await box.getByTestId("thread-open-file").click();
      await page.getByText("const lamp60 = 59;").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(400);
      ctx.expect(!(await box.isVisible()), "The box left with the grid");
      await ctx.shot("grid-file");
      await page.goto(state.url);
      await page.getByText(room(ROOMS)).last().waitFor({ timeout: UI_TIMEOUT_MS });
      for (
        let count = await marginBoxes(page).then((boxes) => boxes.length);
        count > 0;
        count -= 1
      ) {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(400);
      }
      return "under the text in a tile";
    },
  },
  {
    id: "fork",
    label: "A fork answers and works like any agent",
    narrate: "With the toggle on, a copy of the agent answers. It can write files.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const before = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      state.forkQuestion =
        "First create a file named fork.txt with bash. Then use the comment_on_file tool on progress.txt, " +
        "line 1, quote step-1, body FORK WAS HERE. " +
        "Then say in one short sentence what the secret word is.";
      const asked = Date.now();
      await startThread(page, state.forkQuestion, { fork: true });
      const thread = await answered(ctx, state.forkQuestion, 2);
      state.timings.fork = Date.now() - asked;
      ctx.expect(/marigold/i.test(thread.messages[1].body), "The fork knows the conversation");
      ctx.expect(fs.existsSync(path.join(state.root, "fork.txt")), "The fork wrote the file");
      const comments = await client.docThreadsRequest("doc_threads.list.request", {
        cwd: state.root,
      });
      ctx.expect(
        JSON.stringify(comments).includes('"body":"FORK WAS HERE"'),
        "The fork used a Paseo tool",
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
      await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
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
        (await row.innerText()).includes("First create a file"),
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
    id: "background",
    label: "Cmd+Shift+Enter in the message field sends to a fork",
    narrate: "The key sends the text to a fork beside the chat. The agent gets nothing.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const field = page.getByTestId("message-input-root").getByRole("textbox").first();
      await field.click();
      const key = "ControlOrMeta+Shift+Enter";
      const before = await threads(ctx);
      await page.keyboard.press(key);
      await page.waitForTimeout(500);
      ctx.expect((await threads(ctx)).length === before.length, "An empty field starts nothing");
      const rows = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      const first = "Which secret word do you know? Answer with the word only.";
      await page.keyboard.type(first);
      await page.keyboard.press(key);
      await poll(
        () => field.innerText(),
        (text) => text.trim() === "",
        "the field to empty",
      );
      await openBox(page).waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect(
        await field.evaluate((element) => element.contains(document.activeElement)),
        "The cursor stays in the message field",
      );
      const thread = await answered(ctx, first, 2);
      ctx.expect(/marigold|cornflower/i.test(thread.messages[1].body), "The fork knows the chat");
      ctx.expect(
        await field.evaluate((element) => element.contains(document.activeElement)),
        "The cursor is still there after the answer",
      );
      const after = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      ctx.expect(after === rows, `The agent's chat did not change (${rows} → ${after})`);
      const second = "And which key do you know of? One short sentence.";
      await page.keyboard.type(second);
      await page.keyboard.press(key);
      await answered(ctx, second, 2);
      ctx.expect(
        (await openBox(page).innerText()).includes(second),
        "The newest of two boxes is the active one",
      );
      await ctx.shot("background");
      for (const question of [second, first]) {
        const box = page.locator("[data-thread-frame]").filter({ hasText: question });
        await box.getByTestId("thread-close").click();
        await box.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      }
      return thread.messages[1].body.slice(0, 80);
    },
  },
  {
    id: "fork-key",
    label: "Cmd+Shift+Enter in a thread's field sends to a fork",
    narrate: "In a new thread the key turns Fork on and sends. A thread of the agent goes to one.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const key = "ControlOrMeta+Shift+Enter";
      const field = page.getByTestId("message-input-root").getByRole("textbox").first();
      await field.fill("Stays here");
      const before = (await threads(ctx)).length;
      const rows = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      const write = async (text) => {
        await openBox(page).getByTestId("thread-input").fill(text);
        await page.keyboard.press(key);
      };
      const start = async () => {
        await page.waitForTimeout(400);
        await scrollToPhrase(page);
        await page.mouse.wheel(0, -100);
        await page.waitForTimeout(200);
        await selectPhrase(page);
        await page.getByTestId("thread-start").click();
        await openBox(page).getByTestId("thread-fork-toggle").waitFor({ timeout: UI_TIMEOUT_MS });
      };
      await start();
      await openBox(page).getByTestId("thread-fork-toggle").hover();
      await page.getByText("Send thread message to a fork").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("fork-key-tooltip");
      const first = "By key: which door? One short sentence.";
      await write(first);
      const forked = await answered(ctx, first, 2);
      ctx.expect(forked.answeredBy === "fork", `A fork answers: ${forked.answeredBy}`);
      await openBox(page).getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      await write("Reply by key: say it again, shorter.");
      await answered(ctx, first, 4);
      const after = (await client.fetchAgentTimeline(state.agentId, { limit: 0 })).entries.length;
      ctx.expect(after === rows, `The agent's chat did not change (${rows} → ${after})`);
      await openBox(page).getByTestId("thread-close").click();

      await start();
      const second = "By Enter: which colour is the lantern? One word.";
      await openBox(page).getByTestId("thread-input").fill(second);
      await page.keyboard.press("Enter");
      const plain = await answered(ctx, second, 2);
      ctx.expect(plain.answeredBy === "agent", `Enter still asks the agent: ${plain.answeredBy}`);
      await openBox(page).getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      await write("By key again: and where does it hang? One short sentence.");
      const turned = await answered(ctx, second, 4);
      ctx.expect(turned.answeredBy === "fork", `The key turned it over: ${turned.answeredBy}`);
      await openBox(page).getByTestId("thread-fork-line").waitFor({ timeout: UI_TIMEOUT_MS });
      await ctx.shot("fork-key-turned");
      await openBox(page).getByTestId("thread-close").click();
      ctx.expect(
        (await field.innerText()).trim() === "Stays here",
        "The chat's own field kept its text",
      );
      ctx.expect((await threads(ctx)).length === before + 2, "The key started no other thread");
      await field.fill("");
      return `fork: ${forked.messages[1].body.slice(0, 60)}`;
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
      const lines = ["Which wall colour is that?", "One short sentence."];
      const question = lines.join("\n");
      await sendTwoLines(page, page.getByTestId("thread-input"), lines);
      const thread = await answered(ctx, question, 2);
      ctx.expect(
        thread.subject.kind === "page",
        `The thread is on the page: ${thread.subject.kind}`,
      );
      ctx.expect(/green/i.test(thread.messages[1].body), "The answer is about the page");
      await page.getByTestId("thread-message-agent").waitFor({ timeout: UI_TIMEOUT_MS });
      const box = await openBox(page).boundingBox();
      const moved = await text.boundingBox();
      ctx.expect(Math.abs(box.y - moved.y) < 60, "The box stands at the sentence");
      ctx.expect(box.x > moved.x + 180, "And beside the page");
      await ctx.shot("page-thread");
      await page.keyboard.press("Escape");
      await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      await page.waitForTimeout(400);
      const lit = await text.boundingBox();
      await page.mouse.click(lit.x + 90, lit.y + lit.height / 2);
      await openBox(page).filter({ hasText: "wall colour" }).waitFor({ timeout: 3_000 });
      ctx.expect(
        await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"),
        "A click on the lit text of the page opens its thread, with the cursor in it",
      );
      // The chat slides aside.
      await page.waitForTimeout(400);
      const other = page
        .frameLocator('[data-testid="show-page-frame"]')
        .last()
        .getByText("The attic holds");
      const attic = await other.boundingBox();
      await page.mouse.move(attic.x + 1, attic.y + attic.height / 2);
      await page.mouse.down();
      await page.mouse.move(attic.x + 100, attic.y + attic.height / 2, { steps: 12 });
      await page.mouse.up();
      await page.keyboard.press("Tab");
      const second = openBox(page).filter({ hasText: "The attic" });
      await second.waitFor({ timeout: UI_TIMEOUT_MS });
      await page.keyboard.press("Escape");
      await second.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      // The other thread takes over.
      await openBox(page).filter({ hasText: "wall colour" }).waitFor({ timeout: UI_TIMEOUT_MS });
      await page.mouse.move(attic.x + 1, attic.y + attic.height / 2);
      await page.mouse.down();
      await page.mouse.move(attic.x + 100, attic.y + attic.height / 2, { steps: 12 });
      const delay = await startButtonDelay(page);
      ctx.expect(delay < 100, `The button shows at once: ${delay} ms`);
      // The selection took the focus into the page, which keeps its keys from the app.
      await page.keyboard.press("Escape");
      await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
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
  {
    id: "click",
    label: "A click on the lit text opens its thread",
    narrate: "Clicking text that has a thread brings the thread back, whatever kind of text it is.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const message = [
        "The plain words stand first.",
        "",
        "Run `pnpm dev` now, and read [the guide](https://example.com/guide) before the long sentence that wraps onto a second line of the chat, because it goes on and on until there is no more room for it in the column and ends here.",
        "",
        "- a list item",
        "",
        "| Part | State |",
        "| --- | --- |",
        "| Lamp | broken bulb |",
        "",
        "```sh",
        "echo lantern",
        "```",
      ].join("\n");
      const agent = await client.createAgent({
        provider: "omp",
        model: (process.env.PASEO_VERIFY_MODEL ?? ctx.stack.commanderModel).replace(/^omp\//, ""),
        modeId: "full",
        cwd: state.root,
        workspaceId: state.workspaceId,
        title: "Lit agent",
        initialPrompt: `Use no tools. Reply with exactly this Markdown and nothing else:\n\n${message}`,
      });
      await client.waitForFinish(agent.id, ANSWER_TIMEOUT_MS);
      await page.goto(state.url.replace(state.agentId, agent.id));
      const answer = page.locator('[data-message-text="true"]').last();
      await answer.getByText("broken bulb").waitFor({ timeout: UI_TIMEOUT_MS });
      const itemId = await answer.evaluate(
        (element) => element.closest("[data-message-id]").dataset.messageId,
      );
      const start = async (quote) => {
        const { error, thread } = await client.docThreadsRequest("doc_threads.create.request", {
          cwd: "",
          agentId: agent.id,
          subject: { kind: "message", itemId },
          anchor: { quote, startLine: 1, endLine: 1 },
          body: `About ${quote}`,
        });
        ctx.expect(!error, `Thread create failed: ${error}`);
        await page.getByTestId(`thread-mark-${thread.id}`).waitFor({ timeout: UI_TIMEOUT_MS });
      };
      /** The middle of a text in the message, on its first line. */
      const at = (text) =>
        answer.evaluate((element, wanted) => {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const from = node.data.indexOf(wanted);
            if (from < 0) continue;
            const range = document.createRange();
            range.setStart(node, from);
            range.setEnd(node, from + wanted.length);
            const [rect] = range.getClientRects();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, left: rect.x };
          }
          throw new Error(`"${wanted}" is not in the message`);
        }, text);
      const click = async (text) => {
        const { x, y } = await at(text);
        await page.mouse.click(x, y);
      };
      const active = (quote) =>
        openBox(page).filter({ has: page.getByText(`About ${quote}`, { exact: true }) });
      const expectActive = async (quote) => {
        await active(quote).waitFor({ timeout: 3_000 });
        await poll(
          () => active(quote).evaluate((box) => box.contains(document.activeElement)),
          Boolean,
          `The cursor is not in the thread about "${quote}"`,
          2_000,
        );
      };
      const putAway = async () => {
        await page.keyboard.press("Escape");
        await openBox(page).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
        // The chat slides back.
        await page.waitForTimeout(400);
      };
      const wrapping = "before the long sentence that wraps";
      const long = message.slice(message.indexOf(wrapping), message.indexOf(" ends here"));
      const quotes = {
        "plain words": "plain words",
        "pnpm dev": "pnpm dev",
        "a list item": "a list item",
        "broken bulb": "broken bulb",
        "echo lantern": "lantern",
        [long]: "no more room",
      };
      for (const quote of Object.keys(quotes)) await start(quote);
      for (const [quote, clicked] of Object.entries(quotes)) {
        const { x, y } = await at(clicked);
        await page.mouse.move(x, y, { steps: 2 });
        await page.waitForTimeout(100);
        const cursor = await page.evaluate(
          (point) => getComputedStyle(document.elementFromPoint(point.x, point.y)).cursor,
          { x, y },
        );
        ctx.expect(cursor === "pointer", `The pointer over "${clicked}" is a hand: ${cursor}`);
        await page.mouse.click(x, y);
        await expectActive(quote);
        await putAway();
      }
      await click("stand first");
      await page.waitForTimeout(500);
      ctx.expect((await openBox(page).count()) === 0, "A click beside the lit text opens nothing");

      await start("words");
      await click("words");
      await expectActive("words");
      await ctx.shot("click-newest");
      await click("words");
      await expectActive("plain words");
      await click("words");
      await expectActive("words");
      await click("broken bulb");
      await expectActive("broken bulb");
      await click("broken bulb");
      await page.waitForTimeout(500);
      ctx.expect((await active("broken bulb").count()) === 1, "The active thread stays");
      for (let left = await page.getByTestId("thread-margin-box").count(); left > 0; left -= 1) {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
      }

      const word = await at("broken");
      await page.mouse.dblclick(word.x, word.y);
      await page.getByTestId("thread-start").waitFor({ timeout: 2_000 });
      await page.waitForTimeout(500);
      const selected = () => page.evaluate(() => getSelection().toString().trim());
      ctx.expect((await selected()) === "broken", `A double click selects: ${await selected()}`);
      ctx.expect((await openBox(page).count()) === 0, "And opens no thread");
      const from = await at("plain");
      await page.mouse.move(from.left + 1, from.y);
      await page.mouse.down();
      await page.mouse.move(from.left + 60, from.y, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(500);
      ctx.expect((await selected()).startsWith("plain"), `A drag selects: ${await selected()}`);
      ctx.expect((await openBox(page).count()) === 0, "And opens no thread");

      await start("the guide");
      const popup = page.context().waitForEvent("page", { timeout: 5_000 });
      await click("the guide");
      await (await popup).close();
      ctx.expect((await openBox(page).count()) === 0, "A link in lit text opens as a link");

      // No room beside the chat: the thread is under its text.
      await page.setViewportSize({ width: 1000, height: 900 });
      await page.waitForTimeout(500);
      await click("words");
      await expectActive("words");
      await click("words");
      await expectActive("plain words");
      await putAway();
      await page.setViewportSize({ width: 1600, height: 900 });
      return `${Object.keys(quotes).length} kinds of text`;
    },
  },
];
