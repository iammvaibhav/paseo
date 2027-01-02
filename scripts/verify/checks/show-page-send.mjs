import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Answers in a page reach a real agent: `node scripts/verify/run.mjs show-page-send --up --no-itsaplan --no-code-server`. */
export const meta = {
  name: "show-page-send",
  tier: "ui",
  hosts: 1,
  video: true,
  description:
    "A quiz page (choice, free text, slider) sends the reader's answers to the agent that showed it with " +
    "paseo.send: as his message, idle and running, wide and at phone width. Sent answers are there after a " +
    "reload and in the full-size viewer, nothing is sent without a press, and a fork and an archived chat say why not.",
};

const UI_TIMEOUT_MS = 20_000;
const ANSWER_TIMEOUT_MS = 180_000;
const TITLE = "Cell quiz";
const QUIZ = `<h2>Three questions about cells</h2>
<form id="quiz">
  <fieldset class="p-card"><legend>1. Which part makes most of the ATP?</legend>
    <label><input type="radio" name="q1" value="nucleus"> Nucleus</label><br>
    <label><input type="radio" name="q1" value="mitochondrion"> Mitochondrion</label><br>
    <label><input type="radio" name="q1" value="ribosome"> Ribosome</label></fieldset>
  <p><label>2. What does a membrane do?<br><textarea id="q2" rows="2" style="width:100%"></textarea></label></p>
  <p><label>3. How sure are you? <input id="q3" type="range" min="0" max="10" value="5"></label> <output id="sure">5</output></p>
  <button id="send">Send answers</button> <span id="status" class="p-muted"></span>
</form>
<script>
  const form = document.getElementById("quiz"), status = document.getElementById("status");
  const slider = document.getElementById("q3");
  slider.addEventListener("input", () => { document.getElementById("sure").textContent = slider.value; });
  if (paseo.state.get("sent")) status.textContent = "Sent before";
  async function send(){
    const answers = { q1: form.q1.value, q2: document.getElementById("q2").value, q3: Number(slider.value) };
    status.textContent = "Sending";
    const result = await paseo.send(answers, { label: "1: " + answers.q1 + " · 2: " + answers.q2 + " · 3: " + answers.q3 + "/10" });
    status.textContent = result.ok ? "Sent" : result.error;
    if (result.ok) paseo.state.set("sent", true);
  }
  form.addEventListener("submit", (event) => { event.preventDefault(); send(); });
  // On load and whenever a field is put back: neither may reach the agent.
  paseo.send("by itself").then((result) => { window.ownSend = result; });
  slider.addEventListener("change", (event) => { if (!event.isTrusted) paseo.send("restored"); });
</script>`;

const state = { timings: {} };

async function poll(read, accept, describe, timeoutMs = UI_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${describe}; last: ${JSON.stringify(last)?.slice(0, 600)}`);
}

const chatUrl = (agentId) =>
  `${state.base}/workspace/${state.workspaceId}?open=${encodeURIComponent(`agent:${agentId}`)}`;

// Every open chat stays in the document; the hidden ones have a page and a list of their own.
const visible = (testId) => `[data-testid="${testId}"]:visible`;
const quiz = (page, testId = "show-page-frame") => page.frameLocator(visible(testId)).last();

/** The page's messages in the chat, as the reader sees them. */
const bubbles = (page) => page.getByText(`From page “${TITLE}”:`);

/** Scrolls up to the page with the wheel, as a reader does: the chat then stops following the agent. */
async function bringIntoView(page) {
  const frame = page.locator(visible("show-page-frame")).last();
  await frame.waitFor({ timeout: UI_TIMEOUT_MS });
  await page.waitForTimeout(500);
  const chat = await page.locator(visible("agent-chat-scroll")).first().boundingBox();
  await page.mouse.move(chat.x + chat.width / 2, chat.y + 40);
  for (let turn = 0; turn < 60; turn += 1) {
    const box = await frame.boundingBox();
    if (box && box.y >= chat.y) break;
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(400);
  await quiz(page).locator("#send").waitFor({ timeout: UI_TIMEOUT_MS });
}

async function fill(frame, { q1, q2, q3 }) {
  await frame.locator(`input[value="${q1}"]`).check();
  await frame.locator("#q2").fill(q2);
  await frame.locator("#q3").focus();
  await frame.locator("#q3").press("Home");
  for (let step = 0; step < q3; step += 1) await frame.locator("#q3").press("ArrowRight");
}

const statusIs = (frame, text) =>
  poll(
    () => frame.locator("#status").innerText(),
    (shown) => shown.includes(text),
    `The page does not say "${text}"`,
  );

/** The agent repeats the free text it got, so its answer shows that the data arrived. */
const repeated = (page, word) =>
  page.getByText(`GOT ${word}`).last().waitFor({ timeout: ANSWER_TIMEOUT_MS });

const progress = () => {
  const file = path.join(state.root, "progress.txt");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").length : 0;
};

export const steps = [
  {
    id: "quiz",
    label: "A real agent shows a quiz with three questions",
    narrate: "An agent shows a page with a choice, a text field and a slider.",
    async run(ctx) {
      state.root = path.join(fs.realpathSync(ctx.host().home), `page-send-${ctx.stack.runId}`);
      fs.rmSync(state.root, { recursive: true, force: true });
      fs.mkdirSync(state.root, { recursive: true });
      execFileSync("git", ["init", "-qb", "main"], { cwd: state.root });
      fs.writeFileSync(path.join(state.root, "quiz.html"), QUIZ);
      const { client } = ctx.host();
      const created = await client.createWorkspace({
        source: { kind: "directory", path: state.root },
        title: "quiz",
      });
      ctx.expect(!created.error, `Workspace create failed: ${created.error}`);
      state.workspaceId = created.workspace.id;
      const model = (process.env.PASEO_VERIFY_MODEL ?? ctx.stack.commanderModel ?? "").replace(
        /^omp\//,
        "",
      );
      const agent = await client.createAgent({
        provider: "omp",
        model,
        modeId: "full",
        cwd: state.root,
        workspaceId: state.workspaceId,
        title: "Biology teacher",
        initialPrompt:
          `Call show_page once with title "${TITLE}" and path "quiz.html" (it exists; do not read or change it). ` +
          "Then reply with exactly: READY. From then on, whenever a message with answers from that page " +
          "arrives, also while you work, write at once a line of exactly: GOT <q2> <q1> <q3> " +
          "with the values from its JSON, and go on with your work if there is any.",
      });
      state.agentId = agent.id;
      await client.waitForFinish(agent.id, ANSWER_TIMEOUT_MS);
      const { page } = ctx;
      await page.setViewportSize({ width: 1400, height: 900 });
      await page.goto(ctx.host().httpUrl);
      const registry = await page.waitForFunction(() =>
        localStorage.getItem("@paseo:daemon-registry"),
      );
      const [{ serverId }] = JSON.parse(await registry.jsonValue());
      state.base = `${ctx.host().httpUrl}/h/${serverId}`;
      await page.goto(chatUrl(state.agentId));
      await bringIntoView(page);
      const own = await poll(
        () =>
          quiz(page)
            .locator("body")
            .evaluate(() => window.ownSend),
        Boolean,
        "The page's own call was not answered",
      );
      ctx.expect(!own.ok, `A page cannot send while it loads: ${JSON.stringify(own)}`);
      await ctx.shot("before");
      return own.error;
    },
  },
  {
    id: "idle",
    label: "The answers reach the idle agent",
    narrate: "The user answers and presses send. The agent starts and has all three answers.",
    async run(ctx) {
      const { page } = ctx;
      await fill(quiz(page), { q1: "mitochondrion", q2: "marigold", q3: 7 });
      const pressed = Date.now();
      await quiz(page).locator("#send").click();
      await statusIs(quiz(page), "Sent");
      state.timings.idle = Date.now() - pressed;
      await bubbles(page).last().waitFor({ timeout: UI_TIMEOUT_MS });
      await repeated(page, "marigold mitochondrion 7");
      const text = await bubbles(page).last().innerText();
      ctx.expect(
        text === `From page “${TITLE}”: 1: mitochondrion · 2: marigold · 3: 7/10`,
        `The bubble is one readable line: ${text}`,
      );
      const body = await page.locator("body").innerText();
      ctx.expect(!body.includes('{"q1"'), "No JSON in the chat");
      ctx.expect(!body.includes("treat it as form input"), "Nor the note to the agent");
      ctx.expect((await bubbles(page).count()) === 1, "One message for one press");
      await ctx.host().client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      await ctx.shot("idle");
      return `sent in ${state.timings.idle} ms`;
    },
  },
  {
    id: "reload",
    label: "Sent answers are still in the page after a reload",
    narrate: "The app loads again. The answers and the note that they were sent are still there.",
    async run(ctx) {
      const { page } = ctx;
      await page.reload();
      await bringIntoView(page);
      await statusIs(quiz(page), "Sent before");
      const read = (frame) =>
        frame.locator("#quiz").evaluate((form) => ({
          q1: form.q1.value,
          q2: form.querySelector("#q2").value,
          q3: form.querySelector("#q3").value,
        }));
      const answers = await poll(
        () => read(quiz(page)),
        ({ q1, q2, q3 }) => q1 === "mitochondrion" && q2 === "marigold" && q3 === "7",
        "The answers are gone",
      );
      await page.locator(visible("show-page-full-size")).last().click();
      const full = quiz(page, "show-page-full-size-frame");
      await poll(
        () => read(full),
        ({ q2 }) => q2 === "marigold",
        "The full-size view starts empty",
      );
      await full.locator("#q2").fill("cornflower");
      await page.waitForTimeout(400);
      await page.getByTestId("show-page-full-size-close").click();
      await poll(
        () => read(quiz(page)),
        ({ q2 }) => q2 === "cornflower",
        "What was entered in the full-size view is not in the inline page",
      );
      await page.waitForTimeout(1_000);
      ctx.expect((await bubbles(page).count()) === 1, "Loading the page again sent nothing");
      return JSON.stringify(answers);
    },
  },
  {
    id: "running",
    label: "At phone width, the answers reach the agent while it works",
    narrate: "The agent runs a long task. The user sends answers from a phone-sized window.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await client.sendAgentMessage(
        state.agentId,
        "Run 6 separate bash calls, one after the other, never in parallel or in the background. Each runs " +
          "exactly: sleep 6; echo step >> progress.txt . When all are done, reply with exactly: ALL DONE",
      );
      await poll(progress, (count) => count >= 1, "The work did not start", ANSWER_TIMEOUT_MS);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      await bringIntoView(page);
      await fill(quiz(page), { q1: "ribosome", q2: "lavender", q3: 3 });
      const top = (await page.locator(visible("show-page-frame")).last().boundingBox()).y;
      await quiz(page).locator("#send").click();
      await statusIs(quiz(page), "Sent");
      await page.waitForTimeout(400);
      const moved = (await page.locator(visible("show-page-frame")).last().boundingBox()).y - top;
      ctx.expect(Math.abs(moved) < 20, `The page stays where the reader is: moved by ${moved} px`);
      await ctx.shot("phone-sent");
      await repeated(page, "lavender ribosome 3");
      const at = progress();
      ctx.expect(at < 6, `It answered before its work was done, at step ${at}`);
      await ctx.shot("phone-running");
      await poll(progress, (count) => count === 6, "The work stopped", ANSWER_TIMEOUT_MS);
      await client.waitForFinish(state.agentId, ANSWER_TIMEOUT_MS);
      return `answered at step ${at} of 6, and the work went on`;
    },
  },
  {
    id: "elsewhere",
    label: "A fork and an archived chat say why nothing was sent",
    narrate: "In a copy of the chat, and in an archived one, the page says why it cannot send.",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      await page.setViewportSize({ width: 1400, height: 900 });
      const fork = await client.forkAgent(state.agentId, "Reply with exactly: COPY", {});
      await client.waitForFinish(fork.agentId, ANSWER_TIMEOUT_MS);
      const refuse = async (agentId, reason) => {
        await page.goto(chatUrl(agentId));
        await bringIntoView(page);
        const before = await bubbles(page).count();
        await fill(quiz(page), { q1: "nucleus", q2: "thistle", q3: 1 });
        await quiz(page).locator("#send").click();
        await statusIs(quiz(page), reason);
        await page.getByText(reason).first().waitFor({ timeout: 3_000 });
        ctx.expect((await bubbles(page).count()) === before, `${reason}: no message was left`);
      };
      await refuse(fork.agentId, "this page belongs to the chat this one was forked from");
      await ctx.shot("fork");
      await client.archiveAgent(state.agentId);
      await refuse(state.agentId, "this chat is archived");
      await ctx.shot("after");
      return "both refused";
    },
  },
];
