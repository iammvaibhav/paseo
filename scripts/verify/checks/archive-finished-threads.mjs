import fs from "node:fs";
import path from "node:path";

/** Real agents: `node scripts/verify/run.mjs archive-finished-threads --up --no-itsaplan --no-code-server --no-commander`. */
export const meta = {
  name: "archive-finished-threads",
  tier: "ui",
  hosts: 1,
  video: false,
  description:
    "Archive finished threads closes the threads without a dot and leaves the others, whatever " +
    "they are about and whoever answers: on a message, a page, a file, or sent from the message " +
    "field. Undo opens the closed ones again. One whose box stands open on this device has a " +
    "green dot and stays until it is minimised. An answer in a box nobody sees stays unread.",
};

const TIMEOUT_MS = 180_000;
const UI_TIMEOUT_MS = 20_000;
/** Sent from the message field. */
const QUESTIONS = {
  chatRead: "Chat, read: reply with only GREEN. Use no tools.",
  chatUnread: "Chat, unread: reply with only GOLD. Use no tools.",
  chatElsewhere: "Chat, read elsewhere: reply with only TEAL. Use no tools.",
  parent: "Parent of a subagent: reply with only BLUE. Use no tools.",
  failed: "Failed: run `sleep 170` with your shell tool, then reply with only RED.",
  running: "Running: run `sleep 175` with your shell tool, then reply with only GREY.",
  waiting: "Waiting for a permission: reply with only PINK. Use no tools.",
};
const PAGE = { kind: "page", itemId: "page-1", title: "Plan" };
/** On words of the agent's answer, on a page, or on the file. */
const SELECTIONS = {
  textRead: { quote: "door", body: "Text, read: which colour is it? One word." },
  textUnread: { quote: "window", body: "Text, unread: which colour is it? One word." },
  forkRead: { quote: "blue", body: "Fork, read: which thing is it? One word.", answeredBy: "fork" },
  forkUnread: {
    quote: "green",
    body: "Fork, unread: which thing is it? One word.",
    answeredBy: "fork",
  },
  pageRead: { quote: "plan", body: "Page, read: say OK.", subject: PAGE, answeredBy: "fork" },
  pageUnread: { quote: "plan", body: "Page, unread: say OK.", subject: PAGE, answeredBy: "fork" },
  fileRead: { quote: "lamp", body: "File, read: what is this line? One word.", path: "notes.txt" },
  fileUnread: { quote: "lamp", body: "File, unread: what is it? One word.", path: "notes.txt" },
  textUnanswered: { quote: "roof", body: "Text, unanswered", send: false },
  textRunning: {
    quote: "wall",
    body: "Text, running: run `sleep 175` with your shell tool, then reply with only GREY.",
    answeredBy: "fork",
  },
};
/** The dot each has in the list. */
const DOTS = {
  chatRead: "read",
  chatElsewhere: "read",
  textRead: "read",
  forkRead: "read",
  pageRead: "read",
  fileRead: "read",
  chatUnread: "unread",
  textUnread: "unread",
  forkUnread: "unread",
  pageUnread: "unread",
  fileUnread: "unread",
  parent: "running",
  running: "running",
  waiting: "running",
  textRunning: "running",
  failed: "failed",
  textUnanswered: "failed",
};
const CLOSED = Object.keys(DOTS)
  .filter((name) => DOTS[name] === "read")
  .toSorted()
  .join();
/** Read before the app opens. The other one with no dot is read on another client later. */
const READ = ["chatRead", "parent", "textRead", "forkRead", "pageRead", "fileRead"];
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

/** The dot of each thread as the list shows it. */
async function dots(page) {
  const shown = await page.evaluate(() =>
    [...document.querySelectorAll("[data-testid^='thread-row-']")].map((row) => [
      row.dataset.testid.slice("thread-row-".length),
      row.querySelector("[data-testid^='thread-dot-']")?.dataset.testid.slice("thread-dot-".length),
    ]),
  );
  const byId = new Map(shown);
  return Object.fromEntries(Object.entries(state.ids).map(([name, id]) => [name, byId.get(id)]));
}

export const steps = [
  {
    id: "threads",
    label: "A chat with read, unread, running and failed threads of every kind",
    async run(ctx) {
      const { client, home, httpUrl, serverId } = ctx.host();
      const root = path.join(fs.realpathSync(home), `threads-${ctx.stack.runId}`);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, "notes.txt"), "lamp\n");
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
        initialPrompt:
          "Use no tools. Reply with only these four paragraphs, a blank line between them:\n\n" +
          "The door is blue.\n\nThe window is green.\n\nThe roof is red.\n\nThe wall is white.",
      });
      state.agentId = agent.id;
      state.settings = settings;
      state.workspaceId = workspace.id;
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
      for (const [name, { quote, path: file, ...fields }] of Object.entries(SELECTIONS)) {
        await create(ctx, name, {
          ...(file
            ? { path: file }
            : { subject: fields.subject ?? { kind: "message", itemId: answer.messageId } }),
          anchor: { quote, startLine: 1, endLine: 1 },
          send: true,
          ...fields,
        });
      }
      const quick = Object.keys(DOTS).filter((name) => DOTS[name] === "unread");
      const started = await poll(
        () => threads(ctx),
        (all) => [...quick, ...READ, "chatElsewhere", "waiting"].every((name) => all[name].unread),
        "the short answers did not finish",
      );
      for (const name of READ) {
        ctx.expect(!started[name].finished, `${name} is not finished before it is read`);
        await request(ctx, "doc_threads.mark_read.request", { threadId: state.ids[name] });
      }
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
          now.failed.delivery.state === "failed" &&
          now.parent.busy &&
          now.waiting.unread &&
          now.waiting.delivery.state === "working" &&
          Object.keys(DOTS).every(
            (name) => now[name].finished === (DOTS[name] === "read" && name !== "chatElsewhere"),
          ),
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
    label: "The row closes the threads without a dot, and nothing else",
    async run(ctx) {
      const { page } = ctx;
      const { client } = ctx.host();
      const mark = page.getByTestId(`thread-mark-${state.ids.textRead}`);
      await mark.waitFor({ timeout: UI_TIMEOUT_MS });
      await page.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
      const row = page.getByTestId("thread-list-archive-finished");
      await row.waitFor({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await dots(page)).chatElsewhere === "unread", "Not read on any client yet");
      await request(ctx, "doc_threads.mark_read.request", { threadId: state.ids.chatElsewhere });
      await poll(
        () => dots(page),
        (shown) => Object.keys(DOTS).every((name) => shown[name] === DOTS[name]),
        "the list does not show the expected dots",
        UI_TIMEOUT_MS,
      );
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
      ctx.expect(closed.toSorted().join() === CLOSED, `Closed: ${closed.join(", ") || "none"}`);
      await mark.waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      ctx.expect(
        await page.getByTestId(`thread-mark-${state.ids.textUnread}`).isVisible(),
        "The unread thread keeps its mark",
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
    label: "Undo opens both kinds again, with the mark",
    async run(ctx) {
      await ctx.page.getByTestId("threads-archived-undo").click({ timeout: UI_TIMEOUT_MS });
      const after = await poll(
        () => statuses(ctx),
        (all) => Object.values(all).every((status) => status === "open"),
        "Undo did not open the threads",
        UI_TIMEOUT_MS,
      );
      await ctx.page
        .getByTestId(`thread-mark-${state.ids.textRead}`)
        .waitFor({ timeout: UI_TIMEOUT_MS });
      return JSON.stringify(after);
    },
  },
  {
    id: "open",
    label: "Threads that stand open have a green dot and stay until they are minimised",
    async run(ctx) {
      const { page } = ctx;
      const opened = ["chatRead", "textRead", "forkRead", "pageRead", "fileRead"];
      const bodies = {
        ...QUESTIONS,
        ...Object.fromEntries(Object.entries(SELECTIONS).map(([name, { body }]) => [name, body])),
      };
      // Low enough that the boxes do not all fit.
      await page.setViewportSize({ width: 1600, height: 700 });
      const row = (name) => page.getByTestId(`thread-row-${state.ids[name]}`);
      const box = (name) => page.locator("[data-thread-frame]").filter({ hasText: bodies[name] });
      const list = page.getByTestId("thread-list").first();
      // The list is still open.
      for (const name of opened) {
        if (name !== opened[0]) await list.click();
        await row(name).click({ timeout: UI_TIMEOUT_MS });
        await box(name).waitFor({ timeout: UI_TIMEOUT_MS });
        await page.waitForTimeout(500);
      }

      // Scrolled away in either direction, a click on the row brings the box back as a whole.
      const isInView = (name) =>
        box(name).evaluate((frame) => {
          const { top, bottom } = frame.getBoundingClientRect();
          const view = document
            .querySelector("[data-testid='agent-chat-scroll']")
            .getBoundingClientRect();
          return top >= view.top - 1 && bottom <= view.bottom + 1;
        });
      let broughtBack = 0;
      for (const end of [0, 1e6]) {
        for (const name of opened) {
          await page
            .getByTestId("agent-chat-scroll")
            .evaluate((element, top) => element.scrollTo({ top }), end);
          await page.waitForTimeout(400);
          if (await isInView(name)) continue;
          await list.click();
          await row(name).click();
          await poll(() => isInView(name), Boolean, `${name} is not in view`, UI_TIMEOUT_MS);
          broughtBack += 1;
        }
      }
      ctx.expect(broughtBack >= 3, `${broughtBack} boxes were out of view`);

      // Another device has a thread open that is not open here.
      const context = await page
        .context()
        .browser()
        .newContext({
          viewport: { width: 1600, height: 900 },
          storageState: await page.context().storageState(),
        });
      const device = await context.newPage();
      await device.goto(page.url());
      await device.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
      await device.getByTestId(`thread-row-${state.ids.chatElsewhere}`).click();
      const elsewhere = device
        .locator("[data-thread-frame]")
        .filter({ hasText: QUESTIONS.chatElsewhere });
      await elsewhere.waitFor({ timeout: UI_TIMEOUT_MS });

      await list.click();
      const isOpen = (name) => opened.includes(name);
      await poll(
        () => dots(page),
        (shown) =>
          opened.every((name) => shown[name] === "open") &&
          shown.chatElsewhere === "read" &&
          ["chatUnread", "textUnread", "fileUnread"].every((name) => shown[name] === "unread") &&
          shown.running === "running" &&
          shown.textUnanswered === "failed",
        "the list does not show the open threads",
        UI_TIMEOUT_MS,
      );
      for (const [name, text] of [
        ["chatRead", "Open"],
        ["textUnread", "New answer"],
      ]) {
        await row(name).locator("[data-testid^='thread-dot-']").hover();
        await page.getByText(text, { exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
        await ctx.shot(`dot-${name}`);
      }
      const archive = page.getByTestId("thread-list-archive-finished");
      await archive.click();
      const stayed = await poll(
        () => statuses(ctx),
        (all) => all.chatElsewhere === "resolved",
        "the minimised thread was not closed",
        UI_TIMEOUT_MS,
      );
      await page.waitForTimeout(1_000);
      ctx.expect(
        Object.entries(await statuses(ctx)).every(
          ([name, status]) => status === "open" || ["chatElsewhere", "parent"].includes(name),
        ),
        `Everything else stays: ${JSON.stringify(stayed)}`,
      );
      await elsewhere.getByRole("button", { name: "Reopen thread" }).waitFor({
        timeout: UI_TIMEOUT_MS,
      });
      await context.close();

      // Minimised where they stand, they lose the dot and go.
      await page.keyboard.press("Escape");
      for (const name of opened) {
        await list.click();
        await row(name).click();
        await page.waitForTimeout(400);
        await box(name).getByTestId("thread-minimise").click();
        await box(name).waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      }
      await list.click();
      await poll(
        () => dots(page),
        (shown) => opened.every((name) => shown[name] === "read"),
        "a minimised thread still has a dot",
        UI_TIMEOUT_MS,
      );
      await archive.click();
      await poll(
        () => statuses(ctx),
        (all) =>
          Object.keys(all).every(
            (name) =>
              ["chatElsewhere", "parent"].includes(name) ||
              all[name] === (isOpen(name) ? "resolved" : "open"),
          ),
        "the minimised threads were not closed",
        UI_TIMEOUT_MS,
      );
      await page.getByText("5 threads archived").or(page.getByText("6 threads archived")).waitFor();
      await page.getByTestId("threads-archived-undo").last().click();
      await row("chatRead").waitFor({ timeout: UI_TIMEOUT_MS });
      return `${broughtBack} boxes brought back into view`;
    },
  },
  {
    id: "unseen",
    label: "An answer in an open box counts as read only once the box is in front of the user",
    async run(ctx) {
      const { page } = ctx;
      const other = await ctx.host().client.createAgent({
        ...state.settings,
        workspaceId: state.workspaceId,
        title: "Other agent",
        initialPrompt: "Reply with only OK. Use no tools.",
      });
      // Wide enough for the box to stand beside the chat, where it stays open.
      await page.setViewportSize({ width: 1600, height: 900 });
      // The list is still open.
      await page.getByTestId(`thread-row-${state.ids.chatRead}`).click({ timeout: UI_TIMEOUT_MS });
      const box = page.getByTestId("thread-box");
      await box.waitFor({ timeout: UI_TIMEOUT_MS });
      const tab = (id) => page.getByTestId(`workspace-tab-agent_${id}`).first();
      await tab(other.id).click({ timeout: UI_TIMEOUT_MS });
      await box.waitFor({ state: "hidden", timeout: UI_TIMEOUT_MS });
      const isMounted = (await box.count()) > 0;
      await request(ctx, "doc_threads.reply.request", {
        threadId: state.ids.chatRead,
        body: "And now reply with only SILVER.",
        send: true,
      });
      const answered = (all) => all.chatRead.messages.length === 4 && !all.chatRead.busy;
      await poll(() => threads(ctx), answered, "the fork did not answer again");
      await page.waitForTimeout(2_000);
      ctx.expect((await threads(ctx)).chatRead.unread, "Unread while another tab is in front");
      await tab(state.agentId).click();
      await box.waitFor({ timeout: UI_TIMEOUT_MS });
      await poll(
        () => threads(ctx),
        (all) => all.chatRead.finished,
        "the answer is not read once its box shows",
        UI_TIMEOUT_MS,
      );
      return `the hidden box was mounted: ${isMounted}`;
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
      // Its sheet covers the list, so a thread is minimised before it can be archived here.
      await page.getByTestId(`thread-row-${state.ids.forkUnread}`).click();
      const sheet = page.getByTestId("thread-sheet");
      await sheet.waitFor({ timeout: UI_TIMEOUT_MS });
      await poll(
        () => threads(ctx),
        (all) => all.forkUnread.finished,
        "the answer in the sheet is not read",
        UI_TIMEOUT_MS,
      );
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "hidden", timeout: UI_TIMEOUT_MS });
      await page.getByTestId("thread-list").first().click({ timeout: UI_TIMEOUT_MS });
      ctx.expect((await dots(page)).forkUnread === "read", "No dot once the sheet is closed");
      const row = page.getByTestId("thread-list-archive-finished");
      await row.waitFor({ timeout: UI_TIMEOUT_MS });
      // The panel and the toast fade in.
      await page.waitForTimeout(500);
      await ctx.shot("phone");
      await row.click();
      const after = await poll(
        () => statuses(ctx),
        (all) => all.parent === "resolved" && all.forkUnread === "resolved",
        "the thread was not closed",
        UI_TIMEOUT_MS,
      );
      ctx.expect(
        ["waiting", "chatUnread", "textUnread", "textUnanswered"].every(
          (name) => after[name] === "open",
        ),
        `The others stay: ${JSON.stringify(after)}`,
      );
      return JSON.stringify(after);
    },
  },
];
