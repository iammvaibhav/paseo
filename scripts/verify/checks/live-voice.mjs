import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

// Live voice (Gemini Live) end to end on the real web UI, against real Gemini Live and a real
// omp agent. The microphone is synthetic: a getUserMedia override feeds TTS clips (local
// Phonon TTS, 24 kHz PCM16 WAV) into a MediaStream, the way a person speaking into a mic would.
// Every 24 kHz buffer the app plays (the voice model's audio) is recorded too, so the check can
// write the whole spoken conversation next to the video.
//
// Needs: the Gemini key in Aside vault (central config routingSecrets.geminiApiKey is set to the
// vault ref) and the clips in LIVE_VOICE_CLIPS_DIR (default ~/.cache/paseo-verify/live-voice):
//   q1.wav "…What is the project codename the agent told me earlier? Also remember that I want
//          the release notes in French."
//   q2.wav "Okay. Please ask the bigger model to think deeply about this: what is seventeen times
//          twenty three? Then tell me its answer."
//   q3.wav "Thanks. One more thing for later: the demo is on Thursday at four p m."
//   q4.wav "Please tell the agent that voice mode is working fine."
//   q5.wav "What is twelve times twelve? Reply with just the number." (said in relay mode)
//   q6.wav "Which fruit is on the page the agent showed me?"

export const meta = {
  name: "live-voice",
  tier: "ui",
  hosts: 1,
  video: true,
  browserArgs: ["--autoplay-policy=no-user-gesture-required"],
  description:
    "The composer's one voice mode button starts Gemini Live on an existing omp agent: the voice model answers from the agent's transcript and from the text of a page the agent showed, 'ask the bigger model' reaches the real agent and its reply is spoken back, 'tell the agent' passes a statement on as one, relay mode passes the user's own words on and speaks a summary, the voice turns land in the agent chat, and the agent's next typed turn knows what was said by voice.",
};

const GEMINI_KEY_REF =
  process.env.LIVE_VOICE_KEY_REF ?? "aside://iammvaibhav@gmail.com/XY6zHQGf422JauA3";
const CLIPS_DIR =
  process.env.LIVE_VOICE_CLIPS_DIR ??
  path.join(process.env.HOME ?? "", ".cache", "paseo-verify", "live-voice");
const UI_TIMEOUT_MS = 60_000;
/** The composer's voice mode button on a Gemini Live host (composer.voice.enableVoiceMode). */
const VOICE_BUTTON = "Enable Voice mode";
/** A mode switch reopens the Gemini connection, often faster than "Reconnecting…" can be seen. */
const MODE_SWITCH_SETTLE_MS = 3_000;

const state = {
  agentId: null,
  workspaceId: null,
  videoT0: null,
};

function readWavPcm16(file) {
  const buf = fs.readFileSync(file);
  const rate = buf.readUInt32LE(24);
  const dataIdx = buf.indexOf("data");
  const size = buf.readUInt32LE(dataIdx + 4);
  return { rate, pcm: buf.subarray(dataIdx + 8, dataIdx + 8 + size) };
}

async function pollUntil(fn, { timeoutMs, intervalMs = 500, description }) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${description}`);
}

async function timelineItems(ctx) {
  const page = await ctx.host().client.fetchAgentTimeline(state.agentId, { limit: 200 });
  const rows = page?.rows ?? page?.entries ?? page?.items ?? [];
  return rows.map((row) => row.item ?? row);
}

function voiceRows(items, type) {
  return items.filter((item) => item.type === type && item.voiceMirrorKind);
}

async function say(ctx, clip) {
  const { rate, pcm } = readWavPcm16(path.join(CLIPS_DIR, clip));
  const seconds = await ctx.page.evaluate(
    ({ base64, sampleRate }) => window.__liveVoiceTest.say(base64, sampleRate),
    { base64: pcm.toString("base64"), sampleRate: rate },
  );
  // Let the clip play out, plus a beat of silence for Gemini's end-of-speech detection.
  await new Promise((resolve) => setTimeout(resolve, Math.ceil(seconds * 1000) + 1500));
  return seconds;
}

/** Synthetic mic + playback recorder, installed before the app loads. */
function installSyntheticMic() {
  const recorder = { ctx: null, dest: null, nextAt: 0, streamEnd: 0, inputs: [], outputs: [] };
  const ensure = () => {
    if (!recorder.ctx) {
      recorder.ctx = new AudioContext({ sampleRate: 48000 });
      recorder.dest = recorder.ctx.createMediaStreamDestination();
    }
    return recorder.ctx;
  };
  const mediaDevices = navigator.mediaDevices;
  const originalGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
  mediaDevices.getUserMedia = async (constraints) => {
    if (constraints && constraints.audio) {
      const ctx = ensure();
      await ctx.resume().catch(() => undefined);
      return recorder.dest.stream;
    }
    return originalGetUserMedia(constraints);
  };
  // The app streams the voice model's audio into one AudioWorklet ("paseo-pcm-stream") as
  // PCM16 ArrayBuffers; record each one as it is queued.
  const OriginalWorkletNode = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends OriginalWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== "paseo-pcm-stream") return;
      const port = this.port;
      const post = port.postMessage.bind(port);
      port.postMessage = (message, transfer) => {
        try {
          if (message instanceof ArrayBuffer) {
            const pcm = new Int16Array(message.slice(0));
            const start = Math.max(Date.now(), recorder.streamEnd);
            recorder.streamEnd = start + (pcm.length / context.sampleRate) * 1000;
            recorder.outputs.push({ wall: start, rate: context.sampleRate, pcm });
          } else if (message === "flush") {
            recorder.streamEnd = Date.now();
          }
        } catch {
          // Recording is best effort; playback must never break.
        }
        return post(message, transfer);
      };
    }
  };
  const encode = (int16) => {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  };
  window.__liveVoiceTest = {
    async say(base64, sampleRate) {
      const ctx = ensure();
      await ctx.resume().catch(() => undefined);
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
      const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i += 1) channel[i] = pcm[i] / 0x8000;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(recorder.dest);
      const at = Math.max(ctx.currentTime + 0.05, recorder.nextAt);
      source.start(at);
      recorder.nextAt = at + buffer.duration;
      recorder.inputs.push({
        wall: Date.now() + (at - ctx.currentTime) * 1000,
        rate: sampleRate,
        pcm,
      });
      return buffer.duration;
    },
    dump() {
      const pack = (list) =>
        list.map((clip) => ({ wall: clip.wall, rate: clip.rate, pcm: encode(clip.pcm) }));
      return { inputs: pack(recorder.inputs), outputs: pack(recorder.outputs) };
    },
    playedSeconds() {
      return recorder.outputs.reduce((sum, clip) => sum + clip.pcm.length / clip.rate, 0);
    },
  };
}

/** Mix the recorded clips onto one 24 kHz track aligned with the video's first frame. */
function writeConversationWav(file, dump, t0, endWall) {
  const rate = 24000;
  const total = Math.max(1, Math.ceil(((endWall - t0) / 1000) * rate));
  const mix = new Float32Array(total);
  for (const clip of [...dump.inputs, ...dump.outputs]) {
    const pcm = Buffer.from(clip.pcm, "base64");
    const samples = pcm.length / 2;
    const offset = Math.round(((clip.wall - t0) / 1000) * rate);
    const step = clip.rate / rate;
    const outLength = Math.floor(samples / step);
    for (let i = 0; i < outLength; i += 1) {
      const target = offset + i;
      if (target < 0 || target >= total) continue;
      mix[target] += pcm.readInt16LE(Math.min(samples - 1, Math.floor(i * step)) * 2) / 0x8000;
    }
  }
  const data = Buffer.alloc(total * 2);
  for (let i = 0; i < total; i += 1) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, mix[i])) * 0x7fff), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

export const steps = [
  {
    id: "setup",
    label: "Gemini key in central config; an omp agent learns a codename and shows a page",
    narrate:
      "A real omp agent is told the project codename and shows a page it never read. Live voice gets its key from the vault.",
    async run(ctx) {
      for (const clip of ["q1.wav", "q2.wav", "q3.wav", "q4.wav", "q5.wav", "q6.wav"]) {
        ctx.expect(
          fs.existsSync(path.join(CLIPS_DIR, clip)),
          `clip ${clip} exists in ${CLIPS_DIR}`,
        );
      }
      state.videoT0 = await ctx.page.evaluate(() => performance.timeOrigin);
      await ctx.page.addInitScript(installSyntheticMic);

      const client = ctx.host().client;
      const patched = await client.missionControlConfigPatch({
        routingSecrets: { geminiApiKey: GEMINI_KEY_REF },
      });
      ctx.expect(
        (patched.config?.routingSecretsSet ?? []).includes("geminiApiKey"),
        "central config reports routingSecretsSet geminiApiKey",
      );

      const dir = path.join(ctx.host().home, "projects", `live-voice-${Date.now()}`);
      await fsp.mkdir(dir, { recursive: true });
      state.workspaceId = (
        await client.createWorkspace({ source: { kind: "directory", path: dir } })
      ).workspace?.id;
      ctx.expect(Boolean(state.workspaceId), "workspace created");
      const model = (ctx.stack.commanderModel ?? "").replace(/^omp\//, "");
      ctx.expect(Boolean(model), "stack resolved an omp model");
      const agent = await client.createAgent({
        provider: "omp",
        model,
        cwd: dir,
        workspaceId: state.workspaceId,
        title: "Live voice check",
      });
      state.agentId = agent.id;
      await client.sendAgentMessage(
        state.agentId,
        "For this test, remember: our project codename is BLUE HERON and the launch date is March 14. " +
          "Do not use any tools. Reply with one short sentence confirming.",
      );
      const finished = await client.waitForFinish(state.agentId, 240_000);
      ctx.expect(finished.status === "idle", `context turn ended idle (got ${finished.status})`);

      // The page's text exists only in the file: the agent never reads it, so the voice model
      // can know it only from the shown page.
      const pageFile = path.join(dir, "fruit.html");
      await fsp.writeFile(
        pageFile,
        "<h1>Fruit of the day</h1><p>Today's fruit is <strong>mango</strong>.</p>",
      );
      await client.sendAgentMessage(
        state.agentId,
        `Call the show_page tool once with title "Fruit of the day" and path "${pageFile}". ` +
          "Do not read the file and do not use any other tool. Then reply with just: Shown.",
      );
      const shown = await client.waitForFinish(state.agentId, 240_000);
      ctx.expect(shown.status === "idle", `page turn ended idle (got ${shown.status})`);
      const items = await timelineItems(ctx);
      ctx.expect(
        items.some((item) => item.type === "tool_call" && /show_page/.test(item.name)),
        "the agent showed the page",
      );
      ctx.expect(
        !items.some((item) => item.type !== "tool_call" && /mango/i.test(item.text ?? "")),
        "no message or thought names the fruit",
      );
      return `agent ${state.agentId} (${model}): ${JSON.stringify(finished.lastMessage ?? "")} | then ${JSON.stringify(shown.lastMessage ?? "")}`;
    },
  },
  {
    id: "start-voice",
    label: "The composer's one voice mode button starts Gemini Live",
    narrate:
      "The composer shows a single voice mode button, no dictation mic; clicking it starts a live voice session on this agent.",
    async run(ctx) {
      const page = ctx.page;
      const host = ctx.host();
      const url = `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(state.agentId)}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS });
      await page
        .getByText(/blue heron/i)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const voiceButton = page.getByRole("button", { name: VOICE_BUTTON });
      await voiceButton.first().waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const voiceButtons = await voiceButton.count();
      const dictationButtons = await page.getByRole("button", { name: /dictation/i }).count();
      ctx.expect(voiceButtons === 1, `one voice mode button in the composer (got ${voiceButtons})`);
      ctx.expect(dictationButtons === 0, `no dictation mic (got ${dictationButtons})`);
      await ctx.shot("before");
      await voiceButton.first().click();
      await page
        .getByText(/Gemini Live/)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await page
        .getByText(/Listening/)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("voice-listening");
      return "one voice mode button, no mic; voice mode on; overlay shows Gemini Live · Listening";
    },
  },
  {
    id: "context-answer",
    label: "The voice model answers from the agent's transcript",
    narrate:
      "Asked by voice for the codename, Gemini Live answers Blue Heron from the agent's chat.",
    async run(ctx) {
      await say(ctx, "q1.wav");
      const answered = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const user = voiceRows(items, "user_message").find((item) =>
            /code ?name/i.test(item.text),
          );
          const reply = voiceRows(items, "assistant_message").find((item) =>
            /heron/i.test(item.text),
          );
          return user && reply ? { user, reply } : null;
        },
        { timeoutMs: 60_000, description: "voice rows: codename question and a Blue Heron answer" },
      );
      await ctx.page
        .getByText(/heron/i)
        .last()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("context-answer");
      return `heard: ${JSON.stringify(answered.user.text)} | spoke: ${JSON.stringify(answered.reply.text)}`;
    },
  },
  {
    id: "page-content",
    label: "The voice model knows what a page the agent showed says",
    narrate:
      "Asked about the page the agent showed, Gemini Live answers from the page's own text: mango.",
    async run(ctx) {
      await say(ctx, "q6.wav");
      const answered = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const user = voiceRows(items, "user_message").find((item) => /fruit/i.test(item.text));
          const reply = voiceRows(items, "assistant_message").find((item) =>
            /mango/i.test(item.text),
          );
          return user && reply ? { user, reply } : null;
        },
        { timeoutMs: 60_000, description: "voice rows: the fruit question and a mango answer" },
      );
      await ctx.shot("page-answer");
      return `heard: ${JSON.stringify(answered.user.text)} | spoke: ${JSON.stringify(answered.reply.text)}`;
    },
  },
  {
    id: "ask-the-agent",
    label: '"Ask the bigger model" reaches the real agent and the reply is spoken back',
    narrate:
      "Asked to think deeply, the voice model hands the question to the agent, then speaks its answer.",
    async run(ctx) {
      const before = await ctx.page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      await say(ctx, "q2.wav");
      const result = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const askedIndex = items.findIndex(
            (item) =>
              item.type === "user_message" &&
              !item.voiceMirrorKind &&
              item.text.startsWith("Asked by voice:"),
          );
          if (askedIndex === -1) return null;
          const later = items.slice(askedIndex + 1);
          const agentReply = later.find(
            (item) =>
              item.type === "assistant_message" && !item.voiceMirrorKind && /391/.test(item.text),
          );
          const spoken = voiceRows(later, "assistant_message").find((item) =>
            /391|three hundred (and )?ninety[- ]one/i.test(item.text),
          );
          return agentReply && spoken ? { asked: items[askedIndex], agentReply, spoken } : null;
        },
        {
          timeoutMs: 240_000,
          intervalMs: 1000,
          description: "voice question to the agent, agent reply 391, spoken summary",
        },
      );
      const after = await ctx.page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      ctx.expect(after > before, "the app played the voice model's audio after the question");
      await ctx.shot("agent-reply-spoken");
      return `asked: ${JSON.stringify(result.asked.text)} | agent: ${JSON.stringify(result.agentReply.text.slice(0, 200))} | spoke: ${JSON.stringify(result.spoken.text)}`;
    },
  },
  {
    id: "tell-the-agent",
    label: '"Tell the agent" passes a statement on as one, and the reply is spoken back',
    narrate:
      "Asked to tell the agent something, the voice model passes it on as a statement, not a question, then speaks the agent's reply.",
    async run(ctx) {
      const before = await ctx.page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      await say(ctx, "q4.wav");
      const result = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          // Either prefix is found here, so a wrongly framed relay fails the expect below.
          const relayedIndex = items.findLastIndex(
            (item) =>
              item.type === "user_message" &&
              !item.voiceMirrorKind &&
              /^(Said|Asked) by voice:/.test(item.text) &&
              /working/i.test(item.text),
          );
          if (relayedIndex === -1) return null;
          const later = items.slice(relayedIndex + 1);
          const replyIndex = later.findIndex(
            (item) =>
              item.type === "assistant_message" && !item.voiceMirrorKind && item.text.trim(),
          );
          if (replyIndex === -1) return null;
          const spoken = voiceRows(later.slice(replyIndex + 1), "assistant_message")[0];
          return spoken
            ? { relayed: items[relayedIndex], agentReply: later[replyIndex], spoken }
            : null;
        },
        {
          timeoutMs: 240_000,
          intervalMs: 1000,
          description: "voice message to the agent, agent reply, spoken summary",
        },
      );
      ctx.expect(
        result.relayed.text.startsWith("Said by voice:"),
        `the agent got a statement, not a question (got ${JSON.stringify(result.relayed.text)})`,
      );
      const after = await ctx.page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      ctx.expect(after > before, "the app played the voice model's audio after the message");
      await ctx.shot("agent-told");
      return `relayed: ${JSON.stringify(result.relayed.text)} | agent: ${JSON.stringify(result.agentReply.text.slice(0, 200))} | spoke: ${JSON.stringify(result.spoken.text)}`;
    },
  },
  {
    id: "relay-mode",
    label:
      "R switches to Relay: the user's words go on untouched, the voice model stays silent, and only the reply summary is spoken",
    narrate:
      "The R key switches to Relay. The voice model says nothing while the user's own words go to the agent with no prefix; then it speaks a summary of the reply. A switches back.",
    async run(ctx) {
      const page = ctx.page;
      // The keys act outside text fields and in the composer that the voice bar covers.
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press("r");
      await new Promise((resolve) => setTimeout(resolve, MODE_SWITCH_SETTLE_MS));
      await page
        .getByText(/Listening/)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("relay-on");
      const beforeWords = await page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      await say(ctx, "q5.wav");
      const isRelayed = (item) =>
        item.type === "user_message" && !item.voiceMirrorKind && /twelve|12/i.test(item.text);
      await pollUntil(async () => (await timelineItems(ctx)).some(isRelayed), {
        timeoutMs: 60_000,
        intervalMs: 250,
        description: "the user's words as a prompt",
      });
      // The voice model's answer to the user's words ends its turn before the words go on, and
      // the agent's reply cannot be spoken before the agent has them: anything played by now
      // would be that answer.
      const ackSeconds =
        (await page.evaluate(() => window.__liveVoiceTest.playedSeconds())) - beforeWords;
      const result = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const relayedIndex = items.findLastIndex(isRelayed);
          if (relayedIndex === -1) return null;
          const later = items.slice(relayedIndex + 1);
          const agentReply = later.find(
            (item) =>
              item.type === "assistant_message" && !item.voiceMirrorKind && /144/.test(item.text),
          );
          return agentReply
            ? {
                relayed: items[relayedIndex],
                agentReply,
                voiceRows: voiceRows(later, "user_message"),
              }
            : null;
        },
        {
          timeoutMs: 240_000,
          intervalMs: 500,
          description: "the agent's reply 144",
        },
      );
      const summarySeconds = await pollUntil(
        async () => {
          const played =
            (await page.evaluate(() => window.__liveVoiceTest.playedSeconds())) - beforeWords;
          return played >= 1 ? played : null;
        },
        {
          timeoutMs: 60_000,
          intervalMs: 500,
          description: "a spoken summary of the agent's reply",
        },
      );
      ctx.expect(
        ackSeconds < 0.05,
        `the voice model said nothing while the words went to the agent (played ${ackSeconds.toFixed(2)} s)`,
      );
      ctx.expect(
        !/^(Asked|Said) by voice:/.test(result.relayed.text),
        `relay mode sent the user's words with no prefix (got ${JSON.stringify(result.relayed.text)})`,
      );
      ctx.expect(
        result.voiceRows.length === 0,
        "relay mode mirrors nothing: the user's words are the prompt itself",
      );
      await ctx.shot("relay-reply");
      await page.getByRole("button", { name: "Mute voice replies", exact: true }).click();
      const unmute = page.getByRole("button", { name: "Unmute voice replies", exact: true });
      await unmute.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("speaker-muted");
      await unmute.click();
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press("a");
      await new Promise((resolve) => setTimeout(resolve, MODE_SWITCH_SETTLE_MS));
      await page
        .getByText(/Listening/)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      return `relayed: ${JSON.stringify(result.relayed.text)} | agent: ${JSON.stringify(result.agentReply.text.slice(0, 200))} | acknowledgement played: ${ackSeconds.toFixed(2)}s | summary spoken: ${summarySeconds.toFixed(1)}s | speaker mute toggles | A: back to assistant`;
    },
  },
  {
    id: "stop-voice",
    label: "A last voice-only fact, then voice mode stops",
    narrate: "One more thing is said by voice only, then the session ends.",
    async run(ctx) {
      await say(ctx, "q3.wav");
      await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          return (
            voiceRows(items, "user_message").find((item) => /thursday/i.test(item.text)) ?? null
          );
        },
        { timeoutMs: 60_000, description: "voice row mentioning Thursday" },
      );
      // Give the voice model a moment to acknowledge before stopping.
      await new Promise((resolve) => setTimeout(resolve, 6000));
      const page = ctx.page;
      await page.getByRole("button", { name: "End voice conversation" }).click();
      await page
        .getByRole("button", { name: VOICE_BUTTON })
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      return "voice mode stopped";
    },
  },
  {
    id: "agent-knows",
    label: "The agent's next typed turn knows what was said by voice",
    narrate:
      "Back in the composer, the agent knows the demo day and the release notes language from the voice chat.",
    async run(ctx) {
      const page = ctx.page;
      const client = ctx.host().client;
      const input = page.getByRole("textbox").last();
      await input.click();
      await input.fill(
        "Without using any tools: when is the demo, and in what language do I want the release notes? Answer in one short sentence.",
      );
      await page.keyboard.press("Enter");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const finished = await client.waitForFinish(state.agentId, 240_000);
      const reply = finished.lastMessage ?? "";
      ctx.expect(
        /thursday/i.test(reply),
        `agent reply names Thursday (got ${JSON.stringify(reply)})`,
      );
      ctx.expect(/french/i.test(reply), `agent reply names French (got ${JSON.stringify(reply)})`);
      await page
        .getByText(/french/i)
        .last()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("after");

      const dump = await page.evaluate(() => window.__liveVoiceTest.dump());
      const wav = path.join(ctx.artifactsDir, "live-voice-conversation.wav");
      writeConversationWav(wav, dump, state.videoT0, Date.now());
      return `agent: ${JSON.stringify(reply)} | conversation audio: ${wav} (${dump.inputs.length} clips in, ${dump.outputs.length} chunks out)`;
    },
  },
];
