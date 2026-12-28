import fs from "node:fs";
import path from "node:path";

/** Real agents: `node scripts/verify/run.mjs thread-margin --up --no-itsaplan --no-code-server --no-commander`. */
export const meta = {
  name: "thread-margin",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Every open thread beside a chat can be reached as a whole, reply field included: with 1, 3 " +
    "and 6 of them, at the end and in the middle of the chat, with a tall message box, in a small " +
    "window, and while the agent writes. None covers the message box.",
};

const TIMEOUT_MS = 180_000;
const UI_TIMEOUT_MS = 20_000;
const LONG = "Use no tools. Write the numbers 1 to 40 as words, each on its own line.";
const state = { chat: [], text: null };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function poll(read, accept, describe, timeoutMs = TIMEOUT_MS) {
  let last;
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    last = await read();
    if (accept(last)) return last;
    await pause(200);
  }
  throw new Error(`${describe}; last: ${JSON.stringify(last)?.slice(0, 600)}`);
}

async function request(ctx, type, fields) {
  const response = await ctx.host().client.docThreadsRequest(type, { cwd: "", ...fields });
  if (response.error) throw new Error(`${type}: ${response.error}`);
  return response;
}

/** Everything the checks look at, in window coordinates. */
const look = (page) =>
  page.evaluate(() => {
    const rect = (element) => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return { left, top, right, bottom };
    };
    const scroller = document.querySelector("[data-testid='agent-chat-scroll']");
    const surface = scroller.closest("[data-chat-rail-surface]");
    const rows = [...scroller.querySelectorAll("[data-message-id]")];
    const composer = document.querySelector("[data-testid='message-input-root']");
    const boxes = [...scroller.querySelectorAll("[data-thread-frame]")]
      .filter((frame) => frame.style.opacity !== "0")
      .map((frame) => {
        const field = frame.querySelector("[data-testid='thread-input']");
        const { left, right, top, bottom } = field.getBoundingClientRect();
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return Object.assign(rect(frame), {
          name: frame.querySelector("[data-testid='thread-message-user']")?.innerText ?? "",
          isActive: frame.dataset.threadFrame === "active",
          takesClicks: hit !== null && frame.contains(hit),
        });
      })
      .toSorted((one, other) => one.top - other.top);
    return {
      boxes,
      composer: rect(composer),
      surface: rect(surface),
      lastRow: rows.at(-1).getBoundingClientRect().bottom,
      left: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      scrollTop: scroller.scrollTop,
    };
  });

const isWhole = (box, { surface }) =>
  box.top >= surface.top && box.bottom <= surface.bottom && box.takesClicks;

/** Turns the wheel over a point, down and then up, until the head and the reply field of each were in view. */
async function reachAll(ctx, count, at) {
  const { page } = ctx;
  const seen = new Set();
  const heads = new Set();
  const ends = new Set();
  await page.mouse.move(at.x, at.y);
  const turns = [];
  const trace = [];
  for (const sign of [1, -1]) {
    let last = "";
    let still = 0;
    let turn = 0;
    // A long thread takes some turns itself before anything else moves.
    for (; turn < 90 && still < 14; turn += 1) {
      const now = await look(page);
      for (const box of now.boxes) {
        // In a low window a long thread is as high as the window: its two ends show one by one.
        if (box.top >= now.surface.top && box.top < now.surface.bottom) heads.add(box.name);
        if (box.takesClicks && box.bottom <= now.surface.bottom) ends.add(box.name);
        if (heads.has(box.name) && ends.has(box.name)) seen.add(box.name);
        ctx.expect(
          box.left >= now.composer.right || box.bottom <= now.composer.top,
          `"${box.name.slice(0, 20)}" does not cover the message box`,
        );
      }
      if (seen.size === count) break;
      const places = now.boxes.map(({ top }) => Math.round(top)).join();
      still = places === last ? still + 1 : 0;
      last = places;
      trace.push(`${Math.round(now.scrollTop)}: ${places}`);
      await page.mouse.wheel(0, sign * 120);
      // Longer than one movement of the fingers, so that a long thread passes the wheel on.
      await page.waitForTimeout(170);
    }
    turns.push(turn);
    if (seen.size === count) break;
  }
  const names = [...seen].map((name) => name.slice(0, 9)).join(" ");
  if (seen.size !== count) console.error(trace.join("\n"));
  ctx.expect(seen.size === count, `${seen.size} of ${count} threads were in view: ${names}`);
  return turns.join("/");
}

async function toEnd(page) {
  await page.evaluate(() => {
    const scroller = document.querySelector("[data-testid='agent-chat-scroll']");
    scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(500);
}

const overText = async (page) => {
  const { composer } = await look(page);
  return { x: composer.left + 200, y: composer.top - 200 };
};
const overBoxes = async (page) => {
  const { boxes, surface } = await look(page);
  return { x: boxes[0].left + 60, y: (surface.top + surface.bottom) / 2 };
};

async function openFromList(page, id) {
  await page.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
  await page.getByTestId(`thread-row-${id}`).click({ timeout: UI_TIMEOUT_MS });
  await page.waitForTimeout(500);
}

const isShownWhole = async (ctx, name, when) => {
  const now = await look(ctx.page);
  const box = now.boxes.find((each) => each.name.startsWith(name));
  ctx.expect(box !== undefined && isWhole(box, now), `${when}: all of "${name}" is in view`);
  return now;
};

const composerField = (page) => page.getByTestId("message-input-root").getByRole("textbox").first();

export const steps = [
  {
    id: "chat",
    label: "A chat with six threads on it as a whole and two on its text",
    async run(ctx) {
      const { page } = ctx;
      const { client, home, httpUrl, serverId } = ctx.host();
      const root = path.join(fs.realpathSync(home), `margin-${ctx.stack.runId}`);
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
        title: "House agent",
        initialPrompt:
          "Use no tools. Reply with exactly 25 numbered paragraphs and nothing else. Paragraph N is: " +
          "**N.** Room N of the house has N windows, a wooden floor that was polished last spring, " +
          "and a lamp beside the door that is switched on every evening at seven.",
      });
      state.agentId = agent.id;
      await client.waitForFinish(agent.id, TIMEOUT_MS);
      const { entries } = await client.fetchAgentTimeline(agent.id, { limit: 0 });
      const answer = entries.findLast(({ item }) => item.type === "assistant_message").item;
      const bodies = Array.from({ length: 6 }, (_, index) =>
        index % 2 === 1
          ? `Thread ${index + 1}. ${LONG}`
          : `Thread ${index + 1}. Reply with OK only.`,
      );
      const create = async (fields) =>
        (
          await request(ctx, "doc_threads.create.request", {
            agentId: agent.id,
            send: true,
            ...fields,
          })
        ).thread.id;
      for (const body of bodies) {
        state.chat.push(
          await create({
            subject: { kind: "chat", itemId: "" },
            answeredBy: "fork",
            anchor: { quote: body, startLine: 1, endLine: 1 },
            body,
          }),
        );
      }
      const subject = { kind: "message", itemId: answer.messageId };
      state.text = await create({
        subject,
        answeredBy: "fork",
        anchor: { quote: "Room 24 of the house", startLine: 1, endLine: 1 },
        body: "Text 24. Reply with OK only.",
      });
      state.middle = await create({
        subject,
        answeredBy: "fork",
        anchor: { quote: "Room 9 of the house", startLine: 1, endLine: 1 },
        body: `Text 9. ${LONG}`,
      });
      await poll(
        async () =>
          (await request(ctx, "doc_threads.list.request", { agentId: agent.id, subjects: true }))
            .threads,
        (all) => all.length === 8 && all.every(({ messages }) => messages.length >= 2),
        "the threads were not answered",
      );
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(`${httpUrl}/h/${serverId}/workspace/${workspace.id}?open=agent:${agent.id}`);
      await page.getByTestId("thread-list").first().waitFor({ timeout: UI_TIMEOUT_MS });
      await page.getByText("Room 25 of the house").waitFor({ timeout: UI_TIMEOUT_MS });
      await toEnd(page);
    },
  },
  {
    id: "end",
    label: "At the end of the chat, 1, 3 and 6 threads can all be reached",
    async run(ctx) {
      const { page } = ctx;
      const turns = [];
      for (const [index, id] of state.chat.entries()) {
        await openFromList(page, id);
        const now = await isShownWhole(ctx, `Thread ${index + 1}.`, "Opened");
        const count = now.boxes.length;
        ctx.expect(count === index + 1, `${count} threads are open`);
        for (const [at, box] of now.boxes.entries()) {
          const next = now.boxes[at + 1];
          ctx.expect(!next || next.top >= box.bottom, "No thread is on top of another");
        }
        if (![1, 3, 6].includes(count)) continue;
        await ctx.shot(`end-${count}`);
        await toEnd(page);
        turns.push(await reachAll(ctx, count, await overBoxes(page)));
      }
      return `wheel turns down/up: ${turns.join(" ")}`;
    },
  },
  {
    id: "wheel",
    label: "The wheel first scrolls the thread under it, over the text it moves on to the threads",
    async run(ctx) {
      const { page } = ctx;
      await toEnd(page);
      await openFromList(page, state.chat[1]);
      const messages = page.locator("[data-thread-frame='active']").getByTestId("thread-messages");
      await messages.evaluate((element) => element.scrollTo(0, 0));
      const { x, y, width, height } = await messages.boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      const before = await look(page);
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(300);
      const after = await look(page);
      const scrolled = await messages.evaluate((element) => element.scrollTop);
      ctx.expect(scrolled > 50, `The thread scrolled: ${scrolled}`);
      ctx.expect(
        after.boxes.every((box, index) => Math.abs(box.top - before.boxes[index].top) < 1),
        "The threads stayed where they are",
      );
      // With the first of them where the reader is, the others go far past the end of the chat.
      await openFromList(page, state.chat[0]);
      const text = await reachAll(ctx, 6, await overText(page));
      const now = await look(page);
      ctx.expect(now.left <= 1, `The chat is still at its end: ${now.left}`);
      ctx.expect(!text.includes("/"), "The wheel only had to go down");
      const fades = () =>
        page.getByTestId("agent-chat-scroll").evaluate((element) => {
          const { maskImage } = getComputedStyle(element);
          return maskImage !== "none";
        });
      ctx.expect(!(await fades()), "The last thread is in view, so nothing fades");
      await ctx.shot("past-the-end");
      await openFromList(page, state.chat[0]);
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(400);
      ctx.expect(await fades(), "A thread that the window cuts fades out at its edge");
      await ctx.shot("fade");
      return `over the text: ${text} turns`;
    },
  },
  {
    id: "reply",
    label: "An answer in the lowest thread comes into view as a whole",
    async run(ctx) {
      const { page } = ctx;
      await toEnd(page);
      await openFromList(page, state.chat[0]);
      const over = await overText(page);
      await page.mouse.move(over.x, over.y);
      const isInView = async () => {
        const now = await look(page);
        return now.boxes.some((box) => box.name.startsWith("Thread 5.") && isWhole(box, now));
      };
      for (let turn = 0; turn < 60 && !(await isInView()); turn += 1) {
        await page.mouse.wheel(0, 60);
        await page.waitForTimeout(50);
      }
      const frame = page.locator("[data-thread-frame]").filter({ hasText: "Thread 5." });
      await frame.getByTestId("thread-input").click();
      await page.waitForTimeout(400);
      await isShownWhole(ctx, "Thread 5.", "Clicked");
      await page.keyboard.type("Now the numbers 1 to 15 as words, each on its own line.");
      await page.keyboard.press("Enter");
      await poll(
        () => frame.getByTestId("thread-message-agent").count(),
        (count) => count === 2,
        "no second answer",
      );
      await page.waitForTimeout(500);
      await isShownWhole(ctx, "Thread 5.", "Answered");
      await ctx.shot("answered");
    },
  },
  {
    id: "tall",
    label: "With a tall message box, and in a small window",
    async run(ctx) {
      const { page } = ctx;
      await composerField(page).fill(Array.from({ length: 14 }, (_, n) => `Line ${n}`).join("\n"));
      await page.waitForTimeout(500);
      await toEnd(page);
      const now = await look(page);
      ctx.expect(now.composer.bottom - now.composer.top > 200, "The message box is tall");
      ctx.expect(now.lastRow <= now.composer.top, "The chat ends above the message box");
      const tall = await reachAll(ctx, 6, await overBoxes(page));
      ctx.expect(
        (await look(page)).boxes.some((box) => box.bottom > now.composer.top + 50),
        "The threads use the space beside the message box",
      );
      await ctx.shot("tall");
      await page.setViewportSize({ width: 1600, height: 520 });
      await page.waitForTimeout(500);
      await toEnd(page);
      const small = await reachAll(ctx, 6, await overBoxes(page));
      await ctx.shot("small");
      await composerField(page).fill("");
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.waitForTimeout(500);
      return `tall ${tall}, small ${small} turns`;
    },
  },
  {
    id: "middle",
    label: "In the middle of the chat, beside the text and with threads that have none",
    async run(ctx) {
      const { page } = ctx;
      const distance = () =>
        page.evaluate(() => {
          const frame = document.querySelector("[data-thread-frame='active']");
          const walker = document.createTreeWalker(
            document.querySelector("[data-chat-rail-rows]"),
            NodeFilter.SHOW_TEXT,
          );
          const quote = frame.innerText.match(/Room \d+ of the house/)[0];
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const start = node.data.indexOf(quote);
            if (start < 0 || frame.contains(node)) continue;
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + quote.length);
            return Math.round(
              frame.getBoundingClientRect().top - range.getBoundingClientRect().top,
            );
          }
          return null;
        });
      await openFromList(page, state.middle);
      await page.waitForTimeout(500);
      await isShownWhole(ctx, "Text 9.", "Opened from the list");
      const first = await distance();
      ctx.expect(Math.abs(first) < 20, `Beside its text: ${first}`);
      await ctx.shot("middle-text");
      // Away from the pile the reader left at the end.
      for (const id of state.chat) {
        await openFromList(page, id);
        await page.locator("[data-thread-frame='active']").getByTestId("thread-minimise").click();
        await page.waitForTimeout(200);
      }
      await openFromList(page, state.middle);
      await page.locator("[data-thread-frame='active']").getByTestId("thread-minimise").click();
      for (const id of state.chat.slice(0, 3)) await openFromList(page, id);
      const now = await isShownWhole(ctx, "Thread 3.", "Opened in the middle");
      ctx.expect(now.left > 300 && now.scrollTop > 100, "The chat is in its middle");
      ctx.expect(now.boxes.length === 3, `${now.boxes.length} threads`);
      await ctx.shot("middle-3");
      // Beside the message box, where the browser could take the field for hidden.
      await page.locator("[data-thread-frame='active']").getByTestId("thread-input").click();
      await page.keyboard.type("Not sent");
      await page.waitForTimeout(300);
      const typed = await look(page);
      ctx.expect(typed.scrollTop === now.scrollTop, "Typing in a thread does not scroll the chat");
      for (let key = 0; key < 8; key += 1) await page.keyboard.press("Backspace");
      await page.getByText("Room 9 of the house has").click();
      await page.keyboard.press("PageDown");
      await page.waitForTimeout(600);
      const paged = await look(page);
      const step = paged.scrollTop - now.scrollTop;
      const shown = paged.composer.top - paged.surface.top;
      ctx.expect(step > 100 && step <= shown, `Page Down skips no text: ${step} of ${shown}`);
      await page.keyboard.press("PageUp");
      await page.waitForTimeout(600);
      await reachAll(ctx, 3, await overBoxes(page));
      for (const id of state.chat.slice(3)) await openFromList(page, id);
      await isShownWhole(ctx, "Thread 6.", "Opened in the middle");
      const turns = await reachAll(ctx, 6, await overBoxes(page));
      await openFromList(page, state.text);
      await isShownWhole(ctx, "Text 24.", "Opened near the end");
      await toEnd(page);
      await reachAll(ctx, 7, await overBoxes(page));
      return `beside its text by ${first}, ${turns} turns`;
    },
  },
  {
    id: "writing",
    label: "While the agent writes, the chat stays at its end and the threads in their place",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await toEnd(page);
      await openFromList(page, state.chat[0]);
      const over = await overBoxes(page);
      await reachAll(ctx, 7, over);
      await openFromList(page, state.chat[0]);
      await page.mouse.move(over.x, over.y);
      for (let turn = 0; turn < 40; turn += 1) {
        await page.mouse.wheel(0, 120);
        await page.waitForTimeout(170);
      }
      await isShownWhole(ctx, "Thread 6.", "At the end of the threads");
      await client.sendAgentMessage(
        state.agentId,
        "Use no tools. Reply with exactly 40 numbered paragraphs about the garden, two sentences each.",
      );
      const start = (await look(page)).scrollTop;
      await poll(
        async () => (await look(page)).scrollTop,
        (top) => top > start + 250,
        "the agent does not write",
      );
      await page.waitForTimeout(600);
      const watched = await page.evaluate(async () => {
        const scroller = document.querySelector("[data-testid='agent-chat-scroll']");
        const frame = [...document.querySelectorAll("[data-thread-frame]")].find((each) =>
          each.innerText.includes("Thread 6."),
        );
        // Observers of sizes run last before a frame is drawn, the deeper element after the other.
        const outer = frame.appendChild(document.createElement("div"));
        const inner = outer.appendChild(document.createElement("div"));
        Object.assign(outer.style, { position: "absolute", visibility: "hidden" });
        let resolveDrawn = () => {};
        const turn = (element) => {
          element.style.width = element.style.width === "1px" ? "2px" : "1px";
        };
        new ResizeObserver(() => turn(inner)).observe(outer);
        new ResizeObserver(() => resolveDrawn()).observe(inner);
        const drawn = () =>
          new Promise((resolve) => {
            resolveDrawn = resolve;
            requestAnimationFrame(() => turn(outer));
          });
        const tops = [];
        const jumps = [];
        const from = scroller.scrollTop;
        let mostLeft = 0;
        for (const until = performance.now() + 4000; performance.now() < until; ) {
          await drawn();
          const top = Math.round(frame.getBoundingClientRect().top);
          if (tops.length > 0 && top !== tops.at(-1)) {
            jumps.push([tops.length, top, scroller.scrollTop, scroller.scrollHeight]);
          }
          tops.push(top);
          mostLeft = Math.max(
            mostLeft,
            scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          );
        }
        return {
          chat: Math.round(scroller.scrollTop - from),
          mostLeft: Math.round(mostLeft),
          moves: Math.max(...tops) - Math.min(...tops),
          tops: tops.filter((top, at) => at === 0 || top !== tops[at - 1]).slice(0, 24),
          jumps,
        };
      });
      ctx.expect(watched.chat > 100, `The chat went on by ${watched.chat} pixels`);
      ctx.expect(watched.moves <= 2, `The thread stood still: ${JSON.stringify(watched)}`);
      await reachAll(ctx, 7, await overBoxes(page));
      await ctx.shot("writing");
      await toEnd(page);
      await client.waitForFinish(state.agentId, TIMEOUT_MS);
      await page.waitForTimeout(800);
      const now = await look(page);
      ctx.expect(now.left <= 1, `The chat is at its end: ${now.left}`);
      return JSON.stringify(watched);
    },
  },
  {
    id: "narrow",
    label: "Without room beside the text, a thread does not cover the message box",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize({ width: 1100, height: 800 });
      await page.waitForTimeout(800);
      const { composer, thread, clip } = await page.evaluate(() => {
        const rect = (id) => {
          const { top, bottom } = document
            .querySelector(`[data-testid='${id}']`)
            .getBoundingClientRect();
          return { top, bottom };
        };
        return {
          composer: rect("message-input-root"),
          thread: rect("thread-box"),
          clip: getComputedStyle(document.querySelector("[data-testid='agent-chat-scroll']"))
            .clipPath,
        };
      });
      await ctx.shot("narrow");
      ctx.expect(thread.bottom <= composer.top, `${thread.bottom} is above ${composer.top}`);
      ctx.expect(clip === "none", "The chat ends above the message box again");
    },
  },
];
