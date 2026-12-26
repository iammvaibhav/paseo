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
//   q7.wav "Reply with just the word okay. Remember the number seven." (relay, Space held)
//   q8.wav "And also the number nine." (relay, Space still held)
//   q9.wav "Reply with just the word okay. The color is green." (relay, after a Space tap)
//   q10.wav "And the shape is a circle." (relay, before the second tap)
//   q11.wav "What codename did this agent tell me?" (on the second agent)
//   q12.wav "What does the message at the very top of my screen say?"
//   q13.wav "Open the agent called Second Agent."
//   q14.wav "Go to the first tab."
// LIVE_VOICE_GROK=1 adds a short call on the Grok login of whoever runs it.

const CLIPS = [
  "q1.wav",
  "q2.wav",
  "q3.wav",
  "q4.wav",
  "q5.wav",
  "q6.wav",
  "q7.wav",
  "q8.wav",
  "q9.wav",
  "q10.wav",
  "q11.wav",
  "q12.wav",
  "q13.wav",
  "q14.wav",
];

export const meta = {
  name: "live-voice",
  tier: "ui",
  hosts: 1,
  video: true,
  browserArgs: ["--autoplay-policy=no-user-gesture-required"],
  description:
    "The composer's one voice mode button starts Gemini Live on an existing omp agent: the voice model answers from the agent's transcript and from the text of a page the agent showed, 'ask the bigger model' reaches the real agent and its reply is spoken back, 'tell the agent' passes a statement on as one, relay mode silently passes the user's own words on and Space held or tapped keeps them collecting across pauses, the voice model reads what is at the top of the user's screen, switching tabs moves the same session to another agent, the voice turns land in the agent chat, and the agent's next typed turn knows what was said by voice.",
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
  secondAgentId: null,
  workspaceId: null,
  videoT0: null,
  /** voice.live.report_view.request messages the app sent. */
  viewReports: [],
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

async function timelineItems(ctx, agentId = state.agentId) {
  const page = await ctx.host().client.fetchAgentTimeline(agentId, { limit: 200 });
  const rows = page?.rows ?? page?.entries ?? page?.items ?? [];
  return rows.map((row) => row.item ?? row);
}

function daemonLogRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Non-JSON log line; ignore.
    }
  }
  return records;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The user's own words relayed as a prompt, found by a pattern; the last one wins. */
function relayedPrompt(items, pattern) {
  return items.findLast(
    (item) => item.type === "user_message" && !item.voiceMirrorKind && pattern.test(item.text),
  );
}

/** Scrolls the visible agent chat; returns whether it is long enough to scroll. */
async function scrollChat(page, to) {
  return page.evaluate((where) => {
    const chat = [...document.querySelectorAll('[data-testid="agent-chat-scroll"]')].find(
      (element) => element.clientHeight > 0,
    );
    if (!chat) return false;
    chat.scrollTop = where === "top" ? 0 : chat.scrollHeight;
    return chat.scrollHeight > chat.clientHeight;
  }, to);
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
      for (const clip of CLIPS) {
        ctx.expect(
          fs.existsSync(path.join(CLIPS_DIR, clip)),
          `clip ${clip} exists in ${CLIPS_DIR}`,
        );
      }
      state.videoT0 = await ctx.page.evaluate(() => performance.timeOrigin);
      await ctx.page.addInitScript(installSyntheticMic);
      ctx.page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => {
          if (typeof payload !== "string" || !payload.includes("voice.live.report_view")) return;
          try {
            state.viewReports.push(JSON.parse(payload).message);
          } catch {
            // Not a session frame.
          }
        });
      });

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
      const [agent, secondAgent] = await Promise.all([
        client.createAgent({
          provider: "omp",
          model,
          cwd: dir,
          workspaceId: state.workspaceId,
          title: "Live voice check",
        }),
        client.createAgent({
          provider: "omp",
          model,
          cwd: dir,
          workspaceId: state.workspaceId,
          title: "Second agent",
        }),
      ]);
      state.agentId = agent.id;
      state.secondAgentId = secondAgent.id;
      await Promise.all([
        client.sendAgentMessage(
          state.agentId,
          "For this test, remember: our project codename is BLUE HERON and the launch date is March 14. " +
            "Do not use any tools. Reply with one short sentence confirming.",
        ),
        client.sendAgentMessage(
          state.secondAgentId,
          "For this test, remember: this agent's codename is RED FALCON. " +
            "Do not use any tools. Reply with one short sentence confirming.",
        ),
      ]);
      const [finished, secondFinished] = await Promise.all([
        client.waitForFinish(state.agentId, 240_000),
        client.waitForFinish(state.secondAgentId, 240_000),
      ]);
      ctx.expect(finished.status === "idle", `context turn ended idle (got ${finished.status})`);
      ctx.expect(
        secondFinished.status === "idle",
        `second agent's turn ended idle (got ${secondFinished.status})`,
      );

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
      const agentUrl = (agentId) =>
        `${host.httpUrl}/h/${encodeURIComponent(host.serverId)}/workspace/${encodeURIComponent(state.workspaceId)}?open=agent:${encodeURIComponent(agentId)}`;
      // Open the second agent first, so both are tabs of the workspace.
      await page.goto(agentUrl(state.secondAgentId), {
        waitUntil: "domcontentloaded",
        timeout: UI_TIMEOUT_MS,
      });
      await page
        .getByText(/red falcon/i)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await page.goto(agentUrl(state.agentId), {
        waitUntil: "domcontentloaded",
        timeout: UI_TIMEOUT_MS,
      });
      await page
        .getByText(/blue heron/i)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await page
        .locator(`[data-testid="workspace-tab-agent_${state.secondAgentId}"]`)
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
              /^Said by voice:[\s\S]*(17|seventeen)/i.test(item.text),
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
      "R switches to Relay: silent, the user's words go on untouched, and Space held or tapped keeps them collecting across a pause",
    narrate:
      "The R key switches to Relay. Nothing is spoken: the user's own words go to the agent with no prefix, and the reply stays in the chat. Holding Space keeps two sentences said with a pause in one message, sent on release; a tap of Space does the same until the second tap. A switches back.",
    async run(ctx) {
      const page = ctx.page;
      const played = () => page.evaluate(() => window.__liveVoiceTest.playedSeconds());
      // The keys act outside text fields and in the composer that the voice bar covers.
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press("r");
      await sleep(MODE_SWITCH_SETTLE_MS);
      await page
        .getByText(/Listening/)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("relay-on");
      const beforeWords = await played();
      await say(ctx, "q5.wav");
      const result = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const relayed = relayedPrompt(items, /twelve|12/i);
          if (!relayed) return null;
          const later = items.slice(items.indexOf(relayed) + 1);
          const agentReply = later.find(
            (item) =>
              item.type === "assistant_message" && !item.voiceMirrorKind && /144/.test(item.text),
          );
          return agentReply
            ? { relayed, agentReply, voiceRows: voiceRows(later, "user_message") }
            : null;
        },
        {
          timeoutMs: 240_000,
          intervalMs: 500,
          description: "the user's words, then the reply 144",
        },
      );
      // A spoken summary would start within seconds of the reply.
      await sleep(8_000);
      const afterReply = (await played()) - beforeWords;
      ctx.expect(
        afterReply < 0.05,
        `relay mode played nothing, before or after the reply (played ${afterReply.toFixed(2)} s)`,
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

      // Space held: the pause between the two sentences sends nothing; letting go sends both.
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.down("Space");
      await page
        .getByText("Release Space to send")
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("relay-holding");
      await say(ctx, "q7.wav");
      await sleep(3_000);
      const heldEarly = relayedPrompt(await timelineItems(ctx), /seven|\b7\b/i);
      await say(ctx, "q8.wav");
      await page.keyboard.up("Space");
      const held = await pollUntil(
        async () => relayedPrompt(await timelineItems(ctx), /seven|\b7\b/i) ?? null,
        { timeoutMs: 60_000, intervalMs: 250, description: "the held words as one prompt" },
      );
      ctx.expect(!heldEarly, "nothing was sent during the pause while Space was held");
      ctx.expect(
        /nine|\b9\b/i.test(held.text),
        `both sentences went as one message (got ${JSON.stringify(held.text)})`,
      );

      // A tap holds until the next tap.
      await page.keyboard.press("Space");
      await page
        .getByText("Press Space to send")
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("relay-tapped");
      await say(ctx, "q9.wav");
      await sleep(3_000);
      const tappedEarly = relayedPrompt(await timelineItems(ctx), /green/i);
      await say(ctx, "q10.wav");
      await page.keyboard.press("Space");
      const tapped = await pollUntil(
        async () => relayedPrompt(await timelineItems(ctx), /green/i) ?? null,
        { timeoutMs: 60_000, intervalMs: 250, description: "the words said between two taps" },
      );
      ctx.expect(!tappedEarly, "nothing was sent during the pause after a tap");
      ctx.expect(
        /circle/i.test(tapped.text),
        `both sentences went as one message (got ${JSON.stringify(tapped.text)})`,
      );
      const inRelay = (await played()) - beforeWords;
      ctx.expect(inRelay < 0.05, `relay mode stayed silent (played ${inRelay.toFixed(2)} s)`);

      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press("a");
      await sleep(MODE_SWITCH_SETTLE_MS);
      await page
        .getByText(/Listening/)
        .first()
        .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      return `relayed: ${JSON.stringify(result.relayed.text)} | agent: ${JSON.stringify(result.agentReply.text.slice(0, 200))} | played in relay: ${inRelay.toFixed(2)}s | held: ${JSON.stringify(held.text)} | tapped: ${JSON.stringify(tapped.text)} | A: back to assistant`;
    },
  },
  {
    id: "screen",
    label: "The voice model reads what is at the top of the user's screen",
    narrate:
      "The user scrolls the chat back to its first message and asks what is at the top of the screen; Gemini Live reads the screen and answers with the codename message.",
    async run(ctx) {
      const page = ctx.page;
      const reportsBefore = state.viewReports.length;
      ctx.expect(await scrollChat(page, "top"), "the chat is long enough to scroll");
      await pollUntil(
        async () =>
          state.viewReports
            .slice(reportsBefore)
            .find((report) => report.agentId === state.agentId && report.atLatest === false) ??
          null,
        { timeoutMs: 10_000, intervalMs: 200, description: "the app reporting the scrolled view" },
      );
      await ctx.shot("screen-scrolled");
      await say(ctx, "q12.wav");
      const answered = await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const question = voiceRows(items, "user_message").findLast((item) =>
            /screen/i.test(item.text),
          );
          if (!question) return null;
          const later = items.slice(items.indexOf(question) + 1);
          const reply = voiceRows(later, "assistant_message")
            .map((item) => item.text)
            .join(" ");
          return /heron|codename|march/i.test(reply) ? { question, reply } : null;
        },
        { timeoutMs: 60_000, description: "an answer naming the codename message" },
      );
      await ctx.shot("screen-answer");
      await scrollChat(page, "bottom");
      const report = state.viewReports.findLast((item) => item.agentId === state.agentId);
      return `view reported: ${JSON.stringify(report)} | heard: ${JSON.stringify(answered.question.text)} | spoke: ${JSON.stringify(answered.reply)}`;
    },
  },
  {
    id: "agent-switch",
    label: "Switching tabs moves the same voice session to the other agent and back",
    narrate:
      "With voice on, the user opens the second agent's tab. The conversation goes on without a restart: Gemini Live names the new agent and answers from its chat, then follows the user back.",
    async run(ctx) {
      const page = ctx.page;
      const tab = (agentId) =>
        page.locator(`[data-testid="workspace-tab-agent_${agentId}"]`).first();
      // The other tab stays mounted, hidden: only what is visible counts.
      const visible = (locator) =>
        locator.filter({ visible: true }).first().waitFor({ timeout: UI_TIMEOUT_MS });
      const liveLabel = page.locator('[data-testid="realtime-voice-live-label"]');
      await tab(state.secondAgentId).click();
      await visible(page.getByText(/red falcon/i));
      const named = await pollUntil(
        async () =>
          voiceRows(await timelineItems(ctx, state.secondAgentId), "assistant_message")[0],
        {
          timeoutMs: 60_000,
          description: "the voice model naming the agent, in that agent's chat",
        },
      );
      await visible(liveLabel);
      await ctx.shot("switched");
      await say(ctx, "q11.wav");
      const answered = await pollUntil(
        async () => {
          const items = await timelineItems(ctx, state.secondAgentId);
          const question = voiceRows(items, "user_message").findLast((item) =>
            /code ?name/i.test(item.text),
          );
          if (!question) return null;
          const later = items.slice(items.indexOf(question) + 1);
          return voiceRows(later, "assistant_message").find((item) => /falcon/i.test(item.text));
        },
        { timeoutMs: 60_000, description: "an answer from the second agent's chat: Red Falcon" },
      );
      await ctx.shot("second-agent-answer");

      await tab(state.agentId).click();
      await visible(page.getByText(/blue heron/i));
      const records = await pollUntil(
        async () => {
          const all = daemonLogRecords(await ctx.readDaemonLog());
          const switches = all.filter((record) => record.msg === "live_voice.agent_switch");
          return switches.some((record) => record.agentId === state.agentId) ? all : null;
        },
        { timeoutMs: 30_000, description: "the session moving back to the first agent" },
      );
      const switches = records.filter((record) => record.msg === "live_voice.agent_switch");
      ctx.expect(
        switches.some(
          (record) => record.from === state.agentId && record.agentId === state.secondAgentId,
        ),
        "the daemon moved the session to the second agent",
      );
      ctx.expect(
        !records.some((record) => record.msg === "live_voice.stopped"),
        "the voice session never restarted",
      );
      await visible(liveLabel.filter({ hasText: /Listening/ }));
      return `named: ${JSON.stringify(named.text)} | answered: ${JSON.stringify(answered.text)} | moves: ${switches.map((record) => `${record.from.slice(0, 8)}→${record.agentId.slice(0, 8)}`).join(", ")}`;
    },
  },
  {
    id: "open-by-voice",
    label: "The voice opens an agent and switches a tab on the caller's screen",
    narrate: "Asked to open the other agent, the app shows it and the call moves to it.",
    async run(ctx) {
      const { page } = ctx;
      const visible = (text) =>
        page.getByText(text).filter({ visible: true }).first().waitFor({ timeout: UI_TIMEOUT_MS });
      const spokenRows = async (agentId) =>
        voiceRows(await timelineItems(ctx, agentId), "assistant_message");
      const before = (await spokenRows(state.secondAgentId)).length;
      await say(ctx, "q13.wav");
      await visible(/red falcon/i);
      const named = await pollUntil(
        async () => (await spokenRows(state.secondAgentId)).slice(before)[0],
        { timeoutMs: 30_000, description: "the voice naming the agent it opened" },
      );
      await ctx.shot("opened-by-voice");
      // Let the sentence play out: speech over it would cut it off.
      await sleep(5_000);
      const first = await page
        .locator('[data-testid^="workspace-tab-"]')
        .filter({ visible: true })
        .first()
        .getAttribute("data-testid");
      await say(ctx, "q14.wav");
      const screens = await pollUntil(
        async () => {
          const all = daemonLogRecords(await ctx.readDaemonLog()).filter(
            (record) => record.msg === "live_voice.screen",
          );
          return all.length >= 2 ? all : null;
        },
        { timeoutMs: 30_000, description: "the tab switch" },
      );
      await sleep(2_000);
      await ctx.shot("tab-by-voice");
      // The next steps go on in the first agent.
      await page.locator(`[data-testid="workspace-tab-agent_${state.agentId}"]`).first().click();
      await visible(/blue heron/i);
      await sleep(8_000);
      return `named: ${JSON.stringify(named.text)} | first tab: ${first} | ${screens.map((record) => `${record.kind} ${record.status}`).join(", ")}`;
    },
  },
  {
    id: "stop-voice",
    label: "A last voice-only fact, then voice mode stops",
    narrate: "One more thing is said by voice only, then the session ends.",
    async run(ctx) {
      await say(ctx, "q3.wav");
      let repeated = false;
      await pollUntil(
        async () => {
          const items = await timelineItems(ctx);
          const heard = voiceRows(items, "user_message").find((item) =>
            /thursday/i.test(item.text),
          );
          if (heard) return heard;
          // Gemini now and then loses what was said; then the voice asks for it again.
          const lost = daemonLogRecords(await ctx.readDaemonLog()).some(
            (record) => record.msg === "live_voice.words_lost",
          );
          if (lost && !repeated) {
            repeated = true;
            await new Promise((resolve) => setTimeout(resolve, 6000));
            await say(ctx, "q3.wav");
          }
          return null;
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
      return `voice mode stopped${repeated ? " (Gemini lost the words once; said again)" : ""}`;
    },
  },
  {
    id: "voice-rows",
    label: "The call and its task are one quiet row each, which open, and find reaches into them",
    narrate:
      "The spoken conversation is one folded row and the task sent by voice another. Both open to the full text.",
    async run(ctx) {
      const page = ctx.page;
      const shown = (testId) => page.locator(`[data-testid="${testId}"]`).filter({ visible: true });
      const call = shown("voice-call-row").first();
      const task = shown("voice-task-row").first();
      // Only the row's text is a button; the middle of the row can lie beside it.
      const toggle = (row) => row.click({ position: { x: 40, y: 12 } });
      // The wheel, as a user would: a chat at its end takes back a scroll that nobody made.
      await page.mouse.move(800, 300);
      for (let turn = 0; turn < 20 && ((await call.boundingBox())?.y ?? 0) < 110; turn += 1) {
        await page.mouse.wheel(0, -120);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      await task.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const folded = `${await call.innerText()} | ${await task.innerText()}`.replace(/\s+/g, " ");
      ctx.expect(/Voice call/.test(folded), `the call is a row (got ${folded})`);
      ctx.expect(/Asked by voice/.test(folded), `the task is a row (got ${folded})`);
      ctx.expect(
        (await page
          .getByText(/read aloud by/)
          .filter({ visible: true })
          .count()) === 0,
        "the instruction to the agent is not visible while folded",
      );
      await ctx.shot("folded");
      await toggle(call);
      await toggle(task);
      await shown("voice-call-lines").first().waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      const sent = await shown("voice-task-text").first().innerText();
      ctx.expect(/read aloud by/.test(sent), "opened, the task shows all the agent got");
      await ctx.shot("opened");
      await toggle(call);
      await toggle(task);
      await shown("voice-call-lines").first().waitFor({ state: "hidden", timeout: UI_TIMEOUT_MS });
      await page.keyboard.press("ControlOrMeta+f");
      await page.keyboard.type("release notes in French");
      await shown("voice-call-lines").first().waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await ctx.shot("found");
      await page.keyboard.press("Escape");
      return folded;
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
      // Typed key by key: Space is voice mode's key outside text fields, and must type here.
      const question =
        "Without using any tools: when is the demo, and in what language do I want the release notes? Answer in one short sentence.";
      await page.keyboard.type(question);
      const typed = await input.innerText();
      ctx.expect(typed === question, `Space types in the composer (got ${JSON.stringify(typed)})`);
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
  {
    id: "grok",
    label: "Grok picked in the host's voice settings answers the next call",
    narrate:
      "The user picks Grok and a voice for this host. The next call runs on Grok, shows how long it lasts, and leaves its length in the chat.",
    async run(ctx) {
      // It uses the login and the weekly allowance of whoever runs the check.
      if (process.env.LIVE_VOICE_GROK !== "1") return "skipped; LIVE_VOICE_GROK=1 runs it";
      const { page } = ctx;
      const host = ctx.host();
      const agentUrl = page.url();
      await page.goto(
        new URL(`/settings/hosts/${encodeURIComponent(host.serverId)}/voice`, host.httpUrl).href,
        { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS },
      );
      const section = page.locator('[data-testid="voice-live-voice"]');
      await section.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await section.getByText("Grok", { exact: true }).click();
      await section.getByRole("button", { name: /^Voice: Ara/ }).click();
      await page.getByText("Liora", { exact: true }).click();
      await section.getByRole("button", { name: /^Voice: Liora/ }).waitFor({ state: "visible" });
      await ctx.shot("grok-settings");
      const config = JSON.parse(await fsp.readFile(path.join(host.home, "config.json"), "utf8"));
      const saved = config.features?.liveVoice;
      ctx.expect(
        saved?.provider === "grok" && saved?.grok?.voice === "liora",
        `the host keeps the choice (got ${JSON.stringify(saved)})`,
      );
      // The daemon looks at its config file every two seconds.
      await sleep(2_500);

      const before = voiceRows(await timelineItems(ctx), "assistant_message").length;
      await page.goto(agentUrl, { waitUntil: "domcontentloaded", timeout: UI_TIMEOUT_MS });
      await page.getByRole("button", { name: VOICE_BUTTON }).first().click();
      const label = page.locator('[data-testid="realtime-voice-live-label"]').first();
      await label.getByText("Grok").waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
      await say(ctx, "q1.wav");
      const answer = await pollUntil(
        async () =>
          voiceRows(await timelineItems(ctx), "assistant_message")
            .slice(before)
            .find((item) => /heron/i.test(item.text)),
        { timeoutMs: 60_000, description: "Grok answers Blue Heron" },
      );
      const timer = await label.locator('[data-testid="realtime-voice-call-timer"]').innerText();
      ctx.expect(/^0:(0[5-9]|[1-5]\d)$/.test(timer), `the call's length is shown (got ${timer})`);
      await ctx.shot("grok-call");
      await page.getByRole("button", { name: "End voice conversation" }).click();
      const note = await pollUntil(
        async () =>
          (await timelineItems(ctx)).find(
            (item) =>
              item.type === "notification" && item.message.startsWith("Voice call with Grok"),
          ),
        { timeoutMs: 20_000, description: "the call's length in the chat" },
      );
      return `spoke: ${JSON.stringify(answer.text)} | bar ${timer} | chat: ${note.message}`;
    },
  },
];
