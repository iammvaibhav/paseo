import fsp from "node:fs/promises";
import path from "node:path";
import { spawnDaemonHost, waitForDaemonHealth } from "../lib/daemon.mjs";
import { killProcessGroup } from "../lib/procs.mjs";
import {
  daemonLogRecords,
  installSyntheticMic,
  pollUntil,
  say,
  sleep,
  voiceRows,
} from "../lib/voice-call.mjs";

// Switching a live voice call between agents by voice, on the real web UI against real Gemini Live
// and real omp agents on two hosts. Needs what live-voice.mjs needs, and these clips:
//   s1.wav "Switch me to the Guitar agent."
//   s2.wav "Hand me over to the deploy agent."
//   s3.wav "Switch me back."
//   s4.wav "What codename did this agent tell me?"
//   s7.wav "And what was the codename of the agent before this one?"
//   s8.wav "Ask the agent to run sleep twelve in the shell and then say the word pineapple."

export const meta = {
  name: "live-voice-switch",
  tier: "ui",
  hosts: 2,
  video: true,
  browserArgs: ["--autoplay-policy=no-user-gesture-required"],
  description:
    "In a live voice call, 'switch me to…' moves the call to an agent in another project and on another host, where it needs no voice set up and knows what was said before, 'switch me back' goes to the one before every time, the app shows the agent's chat and no other device does, looking at another chat by hand moves nothing, and a hidden app has the right chat when it comes back. Losing the agent's host leaves the call on; losing the call's host ends it. At desktop and at phone width.",
};

const GEMINI_KEY_REF =
  process.env.LIVE_VOICE_KEY_REF ?? "aside://iammvaibhav@gmail.com/XY6zHQGf422JauA3";
const UI_TIMEOUT_MS = 60_000;
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
const DRAFT = "a sentence I have not sent";

/** Name, host, codename, and where it lives once it is made. */
const agents = {
  wren: { title: "Wren", host: "commander", codename: "BLUE HERON" },
  guitar: { title: "Guitar Jam", host: "commander", codename: "RED FALCON" },
  deploy: { title: "Fleet deploy", host: "peer-b", codename: "GREEN OTTER" },
};
let otherWindow = null;

const urlOf = (ctx, agent) =>
  `${ctx.host("commander").httpUrl}/h/${encodeURIComponent(agent.serverId)}/workspace/${encodeURIComponent(agent.workspaceId)}?open=agent:${encodeURIComponent(agent.id)}`;

async function items(ctx, agent) {
  const page = await ctx.host(agent.host).client.fetchAgentTimeline(agent.id, { limit: 200 });
  return (page?.rows ?? page?.entries ?? page?.items ?? []).map((row) => row.item ?? row);
}

const shown = (page, testId) => page.locator(`[data-testid="${testId}"]`).filter({ visible: true });

/** The agent's chat is on screen and the voice bar in it names the agent. */
async function expectOn(page, agent) {
  await shown(page, "realtime-voice-live-label")
    .filter({ hasText: agent.title })
    .first()
    .waitFor({ timeout: 20_000 });
  await page
    .getByText(new RegExp(agent.codename, "i"))
    .filter({ visible: true })
    .first()
    .waitFor({ timeout: 20_000 });
}

/** Says a clip and measures from the end of the words to the first sound of the answer. */
async function sayAndTime(ctx, clip) {
  const before = await ctx.page.evaluate(() => window.__liveVoiceTest.dump().outputs.length);
  await say(ctx, clip);
  return pollUntil(
    () =>
      ctx.page.evaluate((count) => {
        const { inputs, outputs } = window.__liveVoiceTest.dump();
        const answer = outputs[count];
        if (!answer) return null;
        const said = inputs.at(-1);
        const bytes = atob(said.pcm);
        // The clips end in silence, which is no part of the sentence.
        let last = bytes.length / 2 - 1;
        for (; last > 0; last--) {
          const low = bytes.charCodeAt(last * 2);
          const value = (((bytes.charCodeAt(last * 2 + 1) << 8) | low) << 16) >> 16;
          if (Math.abs(value) > 600) break;
        }
        return Math.round(answer.wall - (said.wall + (last / said.rate) * 1000));
      }, before),
    { timeoutMs: 20_000, intervalMs: 100, description: `an answer to ${clip}` },
  );
}

async function startCall(ctx, agent) {
  const { page } = ctx;
  await page.goto(urlOf(ctx, agent), { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS });
  await page
    .getByText(new RegExp(agent.codename, "i"))
    .filter({ visible: true })
    .first()
    .waitFor({ timeout: UI_TIMEOUT_MS });
  const input = page.getByRole("textbox").filter({ visible: true }).last();
  await input.click();
  await page.keyboard.type(DRAFT);
  await page
    .getByRole("button", { name: "Enable Voice mode" })
    .filter({ visible: true })
    .first()
    .click();
  await expectOn(page, agent);
  await sleep(1_000);
}

const endCall = async ({ page }) => {
  await page
    .getByRole("button", { name: "End voice conversation" })
    .filter({ visible: true })
    .first()
    .click();
};

/** The page comes from the first host, and a test daemon takes only its own origin otherwise. */
async function allowPageOrigin(host, pageUrl) {
  const file = path.join(host.home, "config.json");
  const config = JSON.parse(await fsp.readFile(file, "utf8"));
  const { origin, port } = new URL(pageUrl);
  config.daemon = {
    ...config.daemon,
    cors: { allowedOrigins: [origin, `http://localhost:${port}`] },
  };
  await fsp.writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
  await host.client.reloadDaemonConfig();
}

async function stopHost(ctx, name) {
  const { pid } = JSON.parse(
    await fsp.readFile(path.join(ctx.host(name).home, "paseo.pid"), "utf8"),
  );
  process.kill(pid, "SIGKILL");
  if (ctx.host(name).pid) await killProcessGroup(ctx.host(name).pid);
}

async function startHost(ctx, name) {
  const { home, port } = ctx.host(name);
  await fsp.rm(path.join(home, "paseo.pid"), { force: true });
  spawnDaemonHost({ hostName: name, homeDir: home, port, password: ctx.password });
  await waitForDaemonHealth({ homeDir: home, expectedPort: port, timeoutMs: 60_000 });
}

export const steps = [
  {
    id: "setup",
    label: "Three agents: two in different projects of one host, one on another host",
    async run(ctx) {
      await ctx.page.addInitScript(installSyntheticMic);
      await allowPageOrigin(ctx.host("peer-b"), ctx.host("commander").httpUrl);
      // Only the host the call starts on: the other one has no key and no live voice.
      await ctx.host("commander").client.missionControlConfigPatch({
        routingSecrets: { geminiApiKey: GEMINI_KEY_REF },
      });
      const model = (ctx.stack.commanderModel ?? "").replace(/^omp\//, "");
      await Promise.all(
        Object.entries(agents).map(async ([key, agent]) => {
          const host = ctx.host(agent.host);
          agent.serverId = host.serverId;
          const dir = path.join(host.home, "projects", `voice-${key}-${Date.now()}`);
          await fsp.mkdir(dir, { recursive: true });
          const created = await host.client.createWorkspace({
            source: { kind: "directory", path: dir },
          });
          agent.workspaceId = created.workspace.id;
          const made = await host.client.createAgent({
            provider: "omp",
            model,
            cwd: dir,
            workspaceId: agent.workspaceId,
            title: agent.title,
          });
          agent.id = made.id;
          await host.client.sendAgentMessage(
            agent.id,
            `For this test, remember: this agent's codename is ${agent.codename}. Do not use any tools. Reply with one short sentence confirming.`,
          );
          const finished = await host.client.waitForFinish(agent.id, 240_000);
          ctx.expect(finished.status === "idle", `${agent.title} is ready (${finished.status})`);
        }),
      );
      return Object.values(agents)
        .map(({ title, host, id }) => `${title} on ${host}: ${id}`)
        .join(" | ");
    },
  },
  {
    id: "switch",
    label: '"Switch me to the Guitar agent" moves the call and shows its chat in the other project',
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize(DESKTOP);
      await startCall(ctx, agents.wren);
      // Another window of the user's, on another device or not: it has no call and must not jump.
      otherWindow = await page.context().newPage();
      await otherWindow.goto(urlOf(ctx, agents.wren), { waitUntil: "domcontentloaded" });
      await page.bringToFront();
      const ms = await sayAndTime(ctx, "s1.wav");
      await expectOn(page, agents.guitar);
      await ctx.shot("guitar");
      const spoken = await pollUntil(
        async () => voiceRows(await items(ctx, agents.guitar), "assistant_message")[0],
        { timeoutMs: 20_000, description: "where the user is now, said aloud" },
      );
      ctx.expect(/guitar jam/i.test(spoken.text), `it says where he is (${spoken.text})`);
      const sent = [
        ...(await items(ctx, agents.wren)),
        ...(await items(ctx, agents.guitar)),
      ].filter((item) => item.type === "user_message" && /switch me/i.test(item.text));
      ctx.expect(sent.length === 0, `no agent got the command (${JSON.stringify(sent)})`);
      return `${ms} ms from the last word to ${JSON.stringify(spoken.text)}`;
    },
  },
  {
    id: "other-host",
    label: "The same call goes on with an agent on the other host",
    async run(ctx) {
      const { page } = ctx;
      await sleep(2_500);
      const timer = () => shown(page, "realtime-voice-call-timer").first().innerText();
      const before = await timer();
      const ms = await sayAndTime(ctx, "s2.wav");
      await expectOn(page, agents.deploy);
      const after = await timer();
      ctx.expect(after > before, `the call's clock runs on (${before}, then ${after})`);
      await ctx.shot("deploy");
      await sleep(2_500);
      await say(ctx, "s4.wav");
      const answer = await pollUntil(
        async () =>
          voiceRows(await items(ctx, agents.deploy), "assistant_message").find((item) =>
            /otter/i.test(item.text),
          ),
        { timeoutMs: 40_000, description: "an answer from the chat on the other host" },
      );
      await sleep(2_500);
      await say(ctx, "s7.wav");
      const before2 = await pollUntil(
        async () =>
          voiceRows(await items(ctx, agents.deploy), "assistant_message").find((item) =>
            /falcon/i.test(item.text),
          ),
        { timeoutMs: 40_000, description: "what the agent on the first host was about" },
      );
      const records = daemonLogRecords(await ctx.readDaemonLog("commander"));
      ctx.expect(
        !records.some((record) => record.msg === "live_voice.stopped"),
        "the session on the first host goes on",
      );
      return `${ms} ms | ${JSON.stringify(answer.text)} | ${JSON.stringify(before2.text)}`;
    },
  },
  {
    id: "back",
    label: '"Switch me back" goes to the agent before this one, every time',
    async run(ctx) {
      const times = [];
      for (const agent of [agents.guitar, agents.deploy, agents.guitar]) {
        await sleep(3_000);
        times.push(await sayAndTime(ctx, "s3.wav"));
        await expectOn(ctx.page, agent);
      }
      await ctx.shot("back");
      return `Guitar Jam, Fleet deploy, Guitar Jam in ${times.join(", ")} ms`;
    },
  },
  {
    id: "pending",
    label:
      "An agent on the other host answers after the user left, and tells it when they are back",
    async run(ctx) {
      await sleep(3_000);
      await sayAndTime(ctx, "s3.wav");
      await expectOn(ctx.page, agents.deploy);
      await sleep(3_000);
      await say(ctx, "s8.wav");
      await pollUntil(
        async () =>
          (await items(ctx, agents.deploy)).some(
            (item) =>
              item.type === "user_message" && /^Said by voice: .*pineapple/i.test(item.text),
          ),
        { timeoutMs: 20_000, description: "the task at the agent on the other host" },
      );
      await sayAndTime(ctx, "s3.wav");
      await expectOn(ctx.page, agents.guitar);
      const said = async (agent, pattern) =>
        voiceRows(await items(ctx, agent), "assistant_message").find(({ text }) =>
          pattern.test(text),
        );
      const announced = await pollUntil(() => said(agents.guitar, /deploy has answered/i), {
        timeoutMs: 60_000,
        description: "word that the agent on the other host has answered",
      });
      await sleep(3_000);
      await sayAndTime(ctx, "s3.wav");
      const told = await pollUntil(() => said(agents.deploy, /pineapple/i), {
        timeoutMs: 30_000,
        description: "its answer, once the user is back",
      });
      await sleep(3_000);
      await sayAndTime(ctx, "s3.wav");
      await expectOn(ctx.page, agents.guitar);
      return `${JSON.stringify(announced.text)}, then ${JSON.stringify(told.text)}`;
    },
  },
  {
    id: "relay",
    label: "Relay takes the same commands, says where the call is, and sends everything else on",
    async run(ctx) {
      const { page } = ctx;
      await sleep(3_000);
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press("r");
      await sleep(3_000);
      const ms = [await sayAndTime(ctx, "s3.wav")];
      await expectOn(page, agents.deploy);
      await sleep(3_000);
      await say(ctx, "s4.wav");
      const relayed = await pollUntil(
        async () =>
          (await items(ctx, agents.deploy)).find(
            (item) =>
              item.type === "user_message" &&
              !item.voiceMirrorKind &&
              /^what code ?name/i.test(item.text),
          ),
        { timeoutMs: 30_000, description: "the words after the switch, at the new agent" },
      );
      await sleep(4_000);
      ms.push(await sayAndTime(ctx, "s3.wav"));
      await expectOn(page, agents.guitar);
      const commands = [
        ...(await items(ctx, agents.guitar)),
        ...(await items(ctx, agents.deploy)),
      ].filter((item) => item.type === "user_message" && /switch me/i.test(item.text));
      ctx.expect(commands.length === 0, `no agent got the command (${JSON.stringify(commands)})`);
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press("a");
      await sleep(3_000);
      return `${ms.join(", ")} ms | sent on: ${JSON.stringify(relayed.text)}`;
    },
  },
  {
    id: "looking",
    label: "Looking at another chat moves nothing; the bar names the agent and leads back to it",
    async run(ctx) {
      const { page } = ctx;
      await page
        .locator(
          `[data-testid^="sidebar-workspace-row-"][data-testid*="${agents.wren.workspaceId}"]`,
        )
        .first()
        .click();
      await page
        .getByText(/blue heron/i)
        .filter({ visible: true })
        .first()
        .waitFor();
      await shown(page, "voice-call-strip").filter({ hasText: "Guitar Jam" }).first().waitFor();
      await sleep(2_000);
      const draft = await page.getByText(DRAFT).filter({ visible: true }).count();
      ctx.expect(draft > 0, "the unsent text in the first chat is still there");
      await ctx.shot("strip");
      await shown(page, "voice-call-strip-agent").first().click();
      await expectOn(page, agents.guitar);
      ctx.expect(
        otherWindow.url().includes(encodeURIComponent(agents.wren.workspaceId)),
        `the other window stayed where it was (${otherWindow.url()})`,
      );
      return "the call stayed with Guitar Jam";
    },
  },
  {
    id: "hidden",
    label: "With the app in the background the voice switches, and the right chat is there after",
    async run(ctx) {
      const { page } = ctx;
      const setHidden = (hidden) =>
        page.evaluate((value) => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => (value ? "hidden" : "visible"),
          });
          document.dispatchEvent(new Event("visibilitychange"));
        }, hidden);
      await setHidden(true);
      const ms = await sayAndTime(ctx, "s2.wav");
      await sleep(1_500);
      await setHidden(false);
      await expectOn(page, agents.deploy);
      await sleep(2_000);
      await endCall(ctx);
      return `${ms} ms`;
    },
  },
  {
    id: "phone",
    label: "The same at phone width: the chat opens, and the bar has the name and the way back",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize(PHONE);
      await startCall(ctx, agents.wren);
      const there = await sayAndTime(ctx, "s2.wav");
      await expectOn(page, agents.deploy);
      await ctx.shot("phone-deploy");
      await sleep(2_500);
      await shown(page, "realtime-voice-switch-back").first().click();
      await expectOn(page, agents.wren);
      await sleep(3_000);
      const again = await sayAndTime(ctx, "s3.wav");
      await expectOn(page, agents.deploy);
      await ctx.shot("phone-back");
      await endCall(ctx);
      return `there in ${there} ms, back by a tap, and back by voice in ${again} ms`;
    },
  },
  {
    id: "lost-agent-host",
    label:
      "The agent's host drops out: the voice says so, the call goes on, and what was said is kept",
    async run(ctx) {
      const { page } = ctx;
      await page.setViewportSize(DESKTOP);
      await startCall(ctx, agents.wren);
      await sayAndTime(ctx, "s2.wav");
      await expectOn(page, agents.deploy);
      await sleep(3_000);
      const sounds = () => page.evaluate(() => window.__liveVoiceTest.dump().outputs.length);
      const before = await sounds();
      // For the next step: once it is back, a call can start on this host.
      await ctx.host("peer-b").client.missionControlConfigPatch({
        routingSecrets: { geminiApiKey: GEMINI_KEY_REF },
      });
      await stopHost(ctx, "peer-b");
      const heard = await pollUntil(async () => (await sounds()) > before, {
        timeoutMs: 30_000,
        description: "word that the host cannot be reached",
      });
      await sleep(6_000);
      const ms = await sayAndTime(ctx, "s3.wav");
      await expectOn(page, agents.wren);
      await startHost(ctx, "peer-b");
      await pollUntil(() => ctx.host("peer-b").client.isConnected, { timeoutMs: 60_000 });
      const kept = await pollUntil(
        async () =>
          voiceRows(await items(ctx, agents.deploy), "assistant_message").find(({ text }) =>
            /reach/i.test(text),
          ),
        { timeoutMs: 60_000, description: "what the voice said meanwhile, in the agent's chat" },
      );
      return `${heard && JSON.stringify(kept.text)}, back in ${ms} ms`;
    },
  },
  {
    id: "lost-call-host",
    label: "The call's host drops out: the call ends, and the app offers a new one with the agent",
    async run(ctx) {
      const { page } = ctx;
      await pollUntil(
        async () => {
          await sayAndTime(ctx, "s2.wav").catch(() => null);
          return shown(page, "realtime-voice-live-label")
            .filter({ hasText: agents.deploy.title })
            .count();
        },
        { timeoutMs: 90_000, intervalMs: 3_000, description: "the call with the agent again" },
      );
      await sleep(3_000);
      await stopHost(ctx, "commander");
      const offer = shown(page, "voice-call-restart").first();
      await offer.waitFor({ timeout: 60_000 });
      await ctx.shot("call-lost");
      const label = await offer.innerText();
      await offer.click();
      await expectOn(page, agents.deploy);
      await sleep(2_000);
      await ctx.shot("call-again");
      await endCall(ctx);
      return label;
    },
  },
];
