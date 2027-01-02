import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { installSyntheticMic, pollUntil, say, sleep, voiceRows } from "../lib/voice-call.mjs";

// A live voice call with an omp agent whose turn stays open for a subagent after it has answered.
// Needs what live-voice.mjs needs, and these clips:
//   s5.wav "Please start the lesson now."
//   s6.wav "Please ask the agent what the word candid means."

export const meta = {
  name: "live-voice-background",
  tier: "ui",
  hosts: 1,
  video: true,
  browserArgs: ["--autoplay-policy=no-user-gesture-required"],
  description:
    "In a live voice call, a finished text of the agent is read aloud at once although its turn waits for a subagent, the voice does not say that the agent is still working, the user's next words are answered in the open turn, and what the agent writes when the subagent is done is read too, each once.",
};

const GEMINI_KEY_REF =
  process.env.LIVE_VOICE_KEY_REF ?? "aside://iammvaibhav@gmail.com/XY6zHQGf422JauA3";
const UI_TIMEOUT_MS = 60_000;
const SUBAGENT_SECONDS = 75;
const state = { agentId: null, workspaceId: null, turnOpenAtLesson: false };

async function rows(ctx) {
  const page = await ctx.host().client.fetchAgentTimeline(state.agentId, { limit: 200 });
  return page?.rows ?? page?.entries ?? page?.items ?? [];
}
const items = async (ctx) => (await rows(ctx)).map((row) => row.item ?? row);
const spoken = async (ctx) => voiceRows(await items(ctx), "assistant_message");
const said = (list) => list.map((item) => item.text).join(" | ");

async function isRunning(ctx) {
  const { agent } = await ctx.host().client.fetchAgent({ agentId: state.agentId });
  return agent.status === "running";
}

export const steps = [
  {
    id: "setup",
    label: "An agent that answers and then waits for a subagent",
    async run(ctx) {
      const { client, home, httpUrl, serverId } = ctx.host();
      await ctx.page.addInitScript(installSyntheticMic);
      await client.missionControlConfigPatch({ routingSecrets: { geminiApiKey: GEMINI_KEY_REF } });
      const dir = path.join(home, "projects", `voice-background-${Date.now()}`);
      await fsp.mkdir(dir, { recursive: true });
      state.workspaceId = (
        await client.createWorkspace({ source: { kind: "directory", path: dir } })
      ).workspace.id;
      const agent = await client.createAgent({
        provider: "omp",
        model: (ctx.stack.commanderModel ?? "").replace(/^omp\//, ""),
        cwd: dir,
        workspaceId: state.workspaceId,
        title: "Teacher",
      });
      state.agentId = agent.id;
      await client.sendAgentMessage(
        agent.id,
        `A rehearsal. When I say "start the lesson", do exactly this. First call the task tool once to start one subagent with the task: run the bash command "sleep ${SUBAGENT_SECONDS}" and then reply PAGE READY. Then, without waiting for it and without any other tool, write this text: "The three words of today are grudging, sarcastic and earnest. Grudging means given unwillingly. Sarcastic means saying the opposite of what you think. Earnest means serious and honest. Which one fits a thank you that is not meant?" When the subagent has reported, write only: "The practice page is ready." Answer questions in between in one sentence. Now reply with just: Understood.`,
      );
      const finished = await client.waitForFinish(agent.id, 240_000);
      ctx.expect(finished.status === "idle", `the agent is ready (${finished.status})`);
      await ctx.page.goto(
        `${httpUrl}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(agent.id)}`,
        { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS },
      );
      const button = ctx.page.getByRole("button", { name: "Enable Voice mode" }).first();
      await button.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await button.click();
      await ctx.page
        .getByText(/Listening/)
        .first()
        .waitFor({ timeout: UI_TIMEOUT_MS });
      return `agent ${agent.id}`;
    },
  },
  {
    id: "answer",
    label: "The answer is read at once while the turn waits for the subagent",
    async run(ctx) {
      await say(ctx, "s5.wav");
      const written = await pollUntil(
        async () =>
          (await rows(ctx)).find(
            ({ item }) =>
              item?.type === "assistant_message" &&
              !item.voiceMirrorKind &&
              /three words of today/i.test(item.text),
          ),
        { timeoutMs: 90_000, intervalMs: 250, description: "the agent's lesson" },
      );
      const wroteAt = Date.now();
      const before = await ctx.page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      await pollUntil(
        async () =>
          (await ctx.page.evaluate(() => window.__liveVoiceTest.playedSeconds())) > before + 2,
        { timeoutMs: 15_000, intervalMs: 200, description: "the lesson, read aloud" },
      );
      const ms = Date.now() - wroteAt;
      ctx.expect(await isRunning(ctx), "the agent's turn is still open");
      await ctx.page
        .locator('[data-testid="realtime-voice-live-label"]')
        .filter({ hasText: /Speaking|Listening/ })
        .first()
        .waitFor({ timeout: 10_000 });
      await ctx.shot("answer");
      return `read aloud within ${ms} ms, turn still open | ${JSON.stringify((written.item ?? written).text.slice(0, 60))}`;
    },
  },
  {
    id: "go-on",
    label: "The user goes on talking, and the agent answers in the open turn",
    async run(ctx) {
      await sleep(14_000);
      const count = (await items(ctx)).length;
      await say(ctx, "s6.wav");
      const answer = await pollUntil(
        async () =>
          (await items(ctx))
            .slice(count)
            .find(
              (item) =>
                item.type === "assistant_message" &&
                !item.voiceMirrorKind &&
                /candid/i.test(item.text),
            ),
        { timeoutMs: 40_000, description: "an answer to the question in between" },
      );
      ctx.expect(await isRunning(ctx), "the subagent still runs");
      return JSON.stringify(answer.text);
    },
  },
  {
    id: "later",
    label: "What the agent writes once the subagent is done is read too, and nothing twice",
    async run(ctx) {
      await pollUntil(
        async () => (await spoken(ctx)).find((item) => /practice page/i.test(item.text)),
        { timeoutMs: 180_000, description: "the later text, read aloud" },
      );
      await sleep(6_000);
      await ctx.page.getByRole("button", { name: "End voice conversation" }).click();
      await sleep(2_000);
      const all = await spoken(ctx);
      const times = (pattern) => all.filter((item) => pattern.test(item.text)).length;
      ctx.expect(times(/still working/i) === 0, `never "still working" (${said(all)})`);
      ctx.expect(times(/earnest/i) === 1, `the lesson was read once (${said(all)})`);
      ctx.expect(times(/sarcastic (fits|is the)/i) === 0, `the question stays his (${said(all)})`);
      ctx.expect(times(/practice page/i) === 1, `the later text was read once (${said(all)})`);
      return said(all);
    },
  },
  {
    id: "recorded",
    label: "The calls are recorded: why the sound stopped, and how it sounded, can be looked up",
    async run(ctx) {
      const { page } = ctx;
      // The synthetic microphone works for one call.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Enable Voice mode" }).first().click();
      const sign = page.locator('[data-testid="realtime-voice-recording"]').first();
      await sign.waitFor({ timeout: 20_000 });
      await sleep(1_500);
      await ctx.shot("recording-sign");
      const heard = () => page.evaluate(() => window.__liveVoiceTest.dump().outputs.length);
      const before = await heard();
      await say(ctx, "s6.wav");
      await pollUntil(async () => (await heard()) > before + 3, {
        timeoutMs: 40_000,
        intervalMs: 100,
        description: "the voice, answering",
      });
      // The user talks over it.
      await say(ctx, "s6.wav");
      await sleep(12_000);
      await sign.click();
      await page
        .locator('[data-testid="realtime-voice-recording"][aria-checked="false"]')
        .waitFor();
      await ctx.shot("recording-off");
      await page.getByRole("button", { name: "End voice conversation" }).click();
      await sleep(3_000);

      const { home } = ctx.host("commander");
      const voice = (...args) =>
        execFileSync(process.execPath, ["packages/cli/bin/paseo", "voice", "calls", ...args], {
          env: { ...process.env, PASEO_HOME: home },
          encoding: "utf8",
        });
      const [call, lesson] = JSON.parse(voice("--json"));
      ctx.log(voice());
      ctx.log(voice("show", call.id));
      const events = JSON.parse(
        voice("show", call.id, "--at", "+0:00", "--window", "600", "--json"),
      );
      const kinds = new Set(events.map(({ ev }) => ev));
      ctx.expect(!/Paseo is|cannot initiate/i.test(said(await spoken(ctx))), "no small talk");
      const wanted = [
        "model_connected",
        "mic_activity",
        "app.play",
        "app.device",
        "app.round_trip",
      ];
      const missing = wanted.filter((kind) => !kinds.has(kind));
      ctx.expect(missing.length === 0, `the log has everything (missing: ${missing})`);
      const cut = events.find(({ ev, why }) => ev === "model_cut" && why);
      ctx.expect(/the user spoke/.test(cut?.why ?? ""), `why it was cut off (${cut?.why})`);
      ctx.expect(
        events.at(-1).ev === "recording_off",
        `nothing after it was off (${events.at(-1).ev})`,
      );

      const file = path.join(home, "moment.wav");
      voice("export", call.id, "--file", file);
      const wav = await fsp.readFile(file);
      const loudness = (channel, fromMs, toMs) => {
        let sum = 0;
        let count = 0;
        for (
          let at = 44 + Math.round(fromMs * 24) * 6;
          at < 44 + Math.round(toMs * 24) * 6;
          at += 6
        ) {
          if (at + 6 > wav.length) break;
          sum += wav.readInt16LE(at + channel * 2) ** 2;
          count += 1;
        }
        return Math.round(Math.sqrt(sum / Math.max(1, count)));
      };
      const appCut = events.find(({ ev }) => ev === "app.cut");
      const [mic, played, after] = [
        loudness(0, 0, call.durationMs),
        loudness(2, appCut.t - 800, appCut.t),
        loudness(2, appCut.t + 20, appCut.t + 400),
      ];
      ctx.expect(mic > 50 && played > 200 && after < 5, `sound: ${mic}, ${played}, ${after}`);
      const perHour = (lesson.bytes / lesson.durationMs) * 3_600_000;
      return `${cut.why} | ${(perHour / 1024 / 1024).toFixed(0)} MB an hour (${Math.round(lesson.durationMs / 1000)} s call)`;
    },
  },
];
