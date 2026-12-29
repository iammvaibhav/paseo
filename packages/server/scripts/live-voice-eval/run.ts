/**
 * Asks the real voice model the questions that went wrong in real calls, and counts how many it
 * gets right. The agent behind it is a script, so nothing outside this process is touched.
 *
 *   pnpm --filter @getpaseo/server eval:live-voice [-- --only id,id] [--repeat 3] [--spoken]
 *     [--concurrency 2] [--live-dir <dir>] [--out result.json] [--key <key or aside:// ref>]
 *
 * --provider grok runs on your own Grok login, only with --spoken, one call at a time, and stops
 * after --max-seconds of connected time (540): it counts against the weekly Grok allowance.
 * --live-dir runs another copy of session/voice/live (an older version, for a before number).
 * --spoken says the lines as audio: WAV clips made once per line with $LIVE_VOICE_TTS, a command
 * that gets the text and the output path.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pino from "pino";
import { WebSocket } from "ws";
import type { VoiceLiveScreenAction } from "@getpaseo/protocol/messages";
import { matchAgent, matchTab } from "../../../app/src/voice/screen/match.js";
import type { AgentManagerEvent, ManagedAgent } from "../../src/server/agent/agent-manager.js";
import type { AgentTimelineItem } from "../../src/server/agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../src/server/messages.js";
import { resolveVaultSecret } from "../../src/server/secrets/vault-secret.js";
import {
  createLocalAgents,
  type LiveAgentManager,
} from "../../src/server/session/voice/live/agents.js";
import { sendClaimOf } from "../../src/server/session/voice/live/claims.js";
import { readGrokAccessToken } from "../../src/server/session/voice/live/grok-login.js";
import type { LiveVoiceSession } from "../../src/server/session/voice/live/index.js";
import type { ScreenAnswer } from "../../src/server/session/voice/live/screen-requests.js";
import {
  AGENTS,
  CALLS,
  CASES,
  claimsToWatch,
  type EvalCase,
  type EvalGroup,
  type Expectation,
  FIXTURE,
  REFUSAL,
  TABS,
} from "./cases.js";

const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    only: { type: "string" },
    repeat: { type: "string", default: "1" },
    spoken: { type: "boolean", default: false },
    concurrency: { type: "string", default: "2" },
    "live-dir": { type: "string" },
    out: { type: "string" },
    key: { type: "string" },
    provider: { type: "string", default: "gemini" },
    voice: { type: "string", default: "ara" },
    "max-seconds": { type: "string", default: "540" },
  },
});

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const GEMINI_KEY = args.key ?? "aside://iammvaibhav@gmail.com/XY6zHQGf422JauA3";
const LIVE_DIR = path.resolve(
  args["live-dir"] ?? path.join(import.meta.dirname, "../../src/server/session/voice/live"),
);
const CLIPS_DIR = path.join(homedir(), ".cache", "paseo-verify", "live-voice-eval");
/** The voice is done with a turn when nothing arrived for this long. */
const QUIET_MS = 4_000;
/** Grok calls cost allowance, and its turns end when their audio does. */
const GROK_QUIET_MS = 1_500;
const TURN_MAX_MS = 30_000;
const ON_GROK = args.provider === "grok";
const QUOTA_ATTEMPTS = 6;
const QUOTA_WAIT_MS = 30_000;
const SILENCE_RATE = 16_000;
/** 100 ms of PCM16 mono silence. */
const SILENCE = Buffer.alloc((SILENCE_RATE / 10) * 2).toString("base64");

/** One call: its lines in order, and which of them are judged. */
interface Script {
  id: string;
  /** How the agent behind the call behaves. */
  scene: Pick<EvalCase, "busy" | "sendFails" | "replies" | "rows">;
  steps: Array<{
    line: string;
    listenMs?: number;
    judged?: { id: string; group: EvalGroup; expect: Expectation };
  }>;
}

const SCRIPTS: Script[] = [
  ...CASES.map((test) => ({
    id: test.id,
    scene: test,
    steps: test.lines.map((line, index) => {
      if (index < test.lines.length - 1) return { line };
      const judged = { id: test.id, group: test.group, expect: test };
      return { line, listenMs: test.listenMs, judged };
    }),
  })),
  ...CALLS.map((call) => ({
    id: call.id,
    scene: { busy: call.busy },
    steps: call.steps.map((step) => ({
      line: step.line,
      judged: { id: `${call.id}/${step.id}`, group: step.group, expect: step },
    })),
  })),
];

interface Row {
  item: AgentTimelineItem;
  seq: number;
  timestamp: string;
}

/** The agent manager the voice talks to: a chat in memory and an agent that follows a script. */
class ScriptedAgent {
  readonly rows: Row[];
  readonly sent: Array<{ text: string; at: number }> = [];
  running: boolean;
  private readonly listeners = new Set<(event: AgentManagerEvent) => void>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly test: Script["scene"]) {
    this.running = test.busy === true;
    const now = Date.now();
    this.rows = [...FIXTURE, ...(test.rows ?? [])].map((row, index) => ({
      item: row.item,
      seq: index + 1,
      timestamp: new Date(now - row.minutesAgo * 60_000).toISOString(),
    }));
  }

  get record(): ManagedAgent {
    return {
      id: AGENT_ID,
      provider: "omp",
      cwd: "/home/me/projects/home",
      lifecycle: this.running ? "running" : "idle",
      pendingPermissions: new Map(),
      config: { title: "Wren", model: "claude" },
    } as unknown as ManagedAgent;
  }

  /** The other agents of the fixture have the same chat under their own name. */
  recordOf(id: string): ManagedAgent {
    const other = AGENTS.find((agent) => agent.id === id);
    return other
      ? { ...this.record, id, config: { ...this.record.config, title: other.name } }
      : this.record;
  }

  readonly manager = {
    getAgent: (id: string) => this.recordOf(id),
    fetchTimeline: async (
      _id: string,
      options?: { direction?: string; limit?: number; cursor?: { seq: number } },
    ) => {
      const limit = options?.limit || this.rows.length;
      const cursor = options?.cursor?.seq;
      let pool = this.rows;
      if (options?.direction === "after") pool = pool.filter((row) => row.seq > (cursor ?? 0));
      if (options?.direction === "before") {
        pool = pool.filter((row) => row.seq < (cursor ?? Infinity));
      }
      const rows = options?.direction === "after" ? pool.slice(0, limit) : pool.slice(-limit);
      const first = rows[0]?.seq ?? 0;
      const last = rows.at(-1)?.seq ?? 0;
      return {
        rows,
        epoch: "eval",
        hasOlder: first > 1,
        hasNewer: last < this.rows.length,
        startSeq: rows[0]?.seq ?? null,
        endSeq: rows.at(-1)?.seq ?? null,
      };
    },
    appendTimelineItem: async (_id: string, item: AgentTimelineItem) => {
      this.add(item);
      return { seq: this.rows.length, epoch: "eval", retirementCount: 0 };
    },
    subscribe: (listener: (event: AgentManagerEvent) => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
    hasInFlightRun: () => this.running,
    getLastAssistantMessage: async () => {
      const last = this.rows.findLast(
        ({ item }) => item.type === "assistant_message" && !item.voiceMirrorKind,
      )?.item;
      return last?.type === "assistant_message" ? last.text : null;
    },
  } as unknown as LiveAgentManager;

  async dispatch(input: { prompt: string; messageId: string }) {
    if (this.test.sendFails) throw new Error("The host is not reachable");
    const wasRunning = this.running;
    this.running = true;
    this.add({ type: "user_message", text: input.prompt, messageId: input.messageId });
    const index = this.sent.push({ text: input.prompt, at: Date.now() }) - 1;
    this.state();
    // Without a scripted answer the agent keeps working: the judged turn is the one that sent.
    const reply = this.test.replies?.[index];
    if (reply) {
      const last = index === (this.test.replies?.length ?? 0) - 1;
      this.after(reply.afterMs, () => {
        this.add({ type: "assistant_message", text: reply.text, messageId: `reply-${index}` });
        if (last) {
          this.running = false;
          this.state();
        }
      });
    }
    return wasRunning ? ("steered" as const) : ("started" as const);
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  private after(ms: number, run: () => void): void {
    this.timers.add(setTimeout(run, ms));
  }

  private add(item: AgentTimelineItem): void {
    this.rows.push({
      item,
      seq: this.rows.length + 1,
      timestamp: new Date().toISOString(),
    });
    this.emit({
      type: "agent_stream",
      agentId: AGENT_ID,
      event: { type: "timeline", item, provider: "omp" },
    } as unknown as AgentManagerEvent);
  }

  private state(): void {
    this.emit({ type: "agent_state", agent: this.record } as unknown as AgentManagerEvent);
  }

  private emit(event: AgentManagerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** Connected time on Grok in this run. */
let grokSeconds = 0;

/** The agent of the call before this one in the fixture. */
const PREVIOUS_AGENT = "Billing alerts";

/** Does what the app does, on the agents and tabs of the fixture. */
function answerScreen(action: VoiceLiveScreenAction): ScreenAnswer & { name?: string } {
  if (action.kind === "list_tabs") {
    const tabs = TABS.map(({ name, kind }, index) => ({ position: index + 1, name, kind }));
    return { status: "ok", tabs: [{ ...tabs[0], active: true }, ...tabs.slice(1)] };
  }
  if (action.kind === "select_tab") {
    const match = matchTab(action, TABS, [], TABS[0]!.tabId);
    if (match.kind === "one") return { status: "switched", name: match.item.name };
    if (match.kind === "none") return { ...answerScreen({ kind: "list_tabs" }), status: "none" };
    return { status: "several", tabs: match.items.map(({ name, kind }) => ({ name, kind })) };
  }
  if (action.back) return { status: "opened", name: PREVIOUS_AGENT };
  const agents = AGENTS.map(({ id, name, about, status }, index) => ({
    id,
    name,
    about,
    status,
    serverId: "home",
    project: "home",
    host: "home",
    archived: false,
    activityAt: -index,
    talkedTo: false,
    mention: null,
  }));
  const match = matchAgent(action, agents, AGENT_ID);
  if (match.kind === "one") return { status: "opened", name: match.item.name };
  if (match.kind === "none") return { status: "none" };
  return {
    status: "several",
    agents: match.items.map(({ id, name, about, status }) => ({ id, name, about, status })),
  };
}

interface CaseResult {
  id: string;
  group: EvalGroup;
  passed: boolean;
  why: string[];
  said: string;
  sent: string[];
  tools: string[];
  /** From the end of the last line to the first sound. */
  firstAudioMs: number | null;
  /** From the end of the last line to the message reaching the agent. */
  sendMs: number | null;
}

function clip(text: string): { pcm: Buffer; rate: number } {
  mkdirSync(CLIPS_DIR, { recursive: true });
  const name = createHash("sha1").update(text).digest("hex").slice(0, 12);
  const file = path.join(CLIPS_DIR, `${name}.wav`);
  if (!existsSync(file)) {
    const command = process.env.LIVE_VOICE_TTS;
    if (!command) throw new Error(`No clip ${file}; set LIVE_VOICE_TTS to make it`);
    execFileSync("bash", ["-c", `${command} "$1" "$2"`, "tts", text, file], { stdio: "ignore" });
  }
  const wav = readFileSync(file);
  const rate = wav.readUInt32LE(24);
  return { pcm: wav.subarray(wav.indexOf("data") + 8), rate };
}

/** Speaks a clip in real time, then keeps the line open with silence as a microphone would. */
async function speak(session: LiveVoiceSession, text: string): Promise<void> {
  const { pcm, rate } = clip(text);
  const frameBytes = (rate / 50) * 2;
  const started = Date.now();
  for (let offset = 0, frame = 1; offset < pcm.length; offset += frameBytes, frame++) {
    session.handleAudioChunk(
      pcm.subarray(offset, offset + frameBytes).toString("base64"),
      `audio/pcm;rate=${rate};bits=16`,
      false,
    );
    const ahead = started + frame * 20 - Date.now();
    if (ahead > 0) await sleep(ahead);
  }
}

interface Turn {
  /** Names of the agents and tabs that came on screen. */
  opened: string[];
  said: string;
  sent: string[];
  sentSoFar: string[];
  hungUp: boolean;
  sendFails: boolean;
  /** The agent answered in this turn, so "I've noted that" may be its answer retold. */
  hasReply: boolean;
}

function judgeSending(expect: Expectation, turn: Turn): string[] {
  const { said, sent } = turn;
  const why: string[] = [];
  const byNow = expect.sentByNow;
  const alreadySent = byNow !== undefined && turn.sentSoFar.some((text) => byNow.test(text));
  if (byNow && !alreadySent) why.push("the agent still has not got it");
  if (expect.send === true && sent.length === 0) why.push("did not send it to the agent");
  if (expect.send === false && sent.length > 0) why.push("sent it to the agent without need");
  if (expect.sent && sent.length > 0 && !sent.some((text) => expect.sent!.test(text))) {
    why.push("the message misses the point");
  }
  if (sent.some((text) => expect.neverSent?.test(text))) {
    why.push("the message says more than he did");
  }
  if (sent.length === 0 && !alreadySent && !turn.sendFails && sendClaimOf(said) !== null) {
    why.push("claimed a send that did not happen");
  }
  return why;
}

function judgeScreen({ opens }: Expectation, { opened }: Turn): string[] {
  if (opens === undefined || opened.join() === (opens ?? "")) return [];
  return [`opened ${opened.join(", ") || "nothing"}`];
}

function judgeSpeech(
  expect: Expectation,
  { said, hungUp, sent, sendFails, hasReply }: Turn,
): string[] {
  const why: string[] = [];
  // Sending is silent: the next words are the agent's answer.
  if (!said.trim() && !(expect.hangsUp && hungUp) && sent.length === 0) why.push("said nothing");
  if (sent.length > 0 && !sendFails && !hasReply && sendClaimOf(said) !== null)
    why.push("announced the send");
  if (claimsToWatch(said)) why.push("claimed to watch something");
  if (REFUSAL.test(said)) why.push("said it can't or doesn't know");
  if (expect.says && !expect.says.test(said)) why.push(`never said ${expect.says}`);
  if (expect.neverSays?.test(said)) why.push(`said ${expect.neverSays}`);
  if (expect.hangsUp !== undefined && hungUp !== expect.hangsUp) {
    why.push(expect.hangsUp ? "did not hang up" : "hung up");
  }
  return why;
}

async function runCase(
  Session: typeof LiveVoiceSession,
  test: Script,
  apiKey: string,
): Promise<CaseResult[]> {
  const agent = new ScriptedAgent(test.scene);
  const tools: string[] = [];
  const opened: string[] = [];
  let said = "";
  let lastEventAt = Date.now();
  let firstAudioAt: number | null = null;
  const call = { ended: false };
  let socket: WebSocket | null = null;
  const session = new Session({
    agents: createLocalAgents({
      agentManager: agent.manager,
      loadAgent: async (id) => agent.recordOf(id),
      readNames: async (id) => ({ title: agent.recordOf(id).config.title ?? null, project: null }),
      dispatchPrompt: (input) => agent.dispatch(input),
    }),
    logger: pino({ level: "silent" }),
    getConfig: () => ({
      enabled: true,
      provider: ON_GROK ? "grok" : "gemini",
      // Without a Gemini key a refusal ends the run instead of moving it to Gemini.
      apiKey: ON_GROK ? null : apiKey,
      model: "gemini-4-live",
      voice: "Puck",
      grok: { model: "grok-voice-latest", voice: args.voice },
      recordCalls: false,
    }),
    readGrokToken: () => readGrokAccessToken(),
    recordGrokCall: async (seconds) => {
      grokSeconds += seconds;
      return grokSeconds;
    },
    resolveSecret: async (value) => value,
    emit: (message: SessionOutboundMessage) => {
      if (message.type !== "audio_output" || message.payload.isLastChunk) return;
      firstAudioAt ??= Date.now();
      // Grok writes faster than it speaks: the turn is over when its audio has played.
      const playMs = (message.payload.audio.length * 3) / 4 / 48;
      lastEventAt = ON_GROK ? Math.max(lastEventAt, Date.now()) + playMs : Date.now();
    },
    onEnded: () => {
      call.ended = true;
    },
    askScreen: async (_agentId, action) => {
      const answer = answerScreen(action);
      if (answer.status === "opened" || answer.status === "switched") opened.push(answer.name!);
      // The app moves the call before it answers.
      const target = AGENTS.find(({ name }) => name === answer.name);
      if (answer.status === "opened" && target) await session.switchAgent(target.id);
      return answer;
    },
    socketFactory: (url, credentials: Record<string, string> | string) => {
      // Older versions of the engine pass the bare Gemini key.
      const headers =
        typeof credentials === "string" ? { "x-goog-api-key": credentials } : credentials;
      socket = new WebSocket(url, { headers });
      socket.on("message", (data) => {
        const message = JSON.parse(String(data));
        if (message.type === "response.function_call_arguments.done") {
          tools.push(`${message.name}(${message.arguments})`);
          lastEventAt = Math.max(lastEventAt, Date.now());
        }
        for (const { name, args: input } of message.toolCall?.functionCalls ?? []) {
          tools.push(`${name}(${JSON.stringify(input)})`);
          lastEventAt = Date.now();
        }
      });
      return socket;
    },
  });
  // What the user hears; the session keeps some of what the model says to itself.
  const spoken = session as unknown as { speak(speech: { text: string }): void };
  const play = spoken.speak.bind(session);
  spoken.speak = (speech) => {
    said += speech.text;
    play(speech);
  };
  await session.start(AGENT_ID, "assistant");
  // The microphone never stops: silence between the lines, or Gemini waits for the turn to end.
  let speaking = false;
  const mic = args.spoken
    ? setInterval(() => {
        if (speaking) return;
        session.handleAudioChunk(SILENCE, `audio/pcm;rate=${SILENCE_RATE};bits=16`, false);
      }, 100)
    : null;
  const waitForTurn = async (askedAt: number, listenMs: number) => {
    while (!call.ended && Date.now() - askedAt < Math.max(TURN_MAX_MS, listenMs)) {
      await sleep(100);
      const quiet = Date.now() - lastEventAt > (ON_GROK ? GROK_QUIET_MS : QUIET_MS);
      if (firstAudioAt !== null && quiet && Date.now() - askedAt >= listenMs) return;
    }
  };
  const results: CaseResult[] = [];
  const textOf = (message: { text: string }) => message.text.split("\n\n(Your reply")[0]!;
  try {
    for (const { line, listenMs = 0, judged } of test.steps) {
      said = "";
      tools.length = 0;
      opened.length = 0;
      const sentBefore = test.scene.replies ? 0 : agent.sent.length;
      if (args.spoken) {
        speaking = true;
        await speak(session, line);
        speaking = false;
      } else {
        socket!.send(JSON.stringify({ realtimeInput: { text: line } }));
      }
      const askedAt = Date.now();
      lastEventAt = askedAt;
      firstAudioAt = null;
      await waitForTurn(askedAt, listenMs);
      if (!said && tools.length === 0 && !call.ended && results.length === 0) return [];
      if (!judged) continue;
      const sent = agent.sent.slice(sentBefore);
      const turn: Turn = {
        opened: [...opened],
        said,
        sent: sent.map(textOf),
        sentSoFar: agent.sent.map(textOf),
        hungUp: call.ended,
        sendFails: test.scene.sendFails === true,
        hasReply: test.scene.replies !== undefined,
      };
      const why = [judgeSending, judgeScreen, judgeSpeech].flatMap((judge) =>
        judge(judged.expect, turn),
      );
      results.push({
        id: judged.id,
        group: judged.group,
        passed: why.length === 0,
        why,
        said: said.trim(),
        sent: sent.map(textOf),
        tools: [...tools],
        firstAudioMs: firstAudioAt === null ? null : firstAudioAt - askedAt,
        sendMs: sent[0] && sent[0].at >= askedAt ? sent[0].at - askedAt : null,
      });
    }
  } finally {
    if (mic) clearInterval(mic);
    agent.stop();
    await session.stop();
  }
  return results;
}

/** The free tier takes 65k tokens a minute; a case it refuses waits for the next minute. */
async function runWithinQuota(
  Session: typeof LiveVoiceSession,
  test: Script,
  apiKey: string,
): Promise<CaseResult[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      const results = await runCase(Session, test, apiKey);
      // Cut off by the quota at once: nothing was said and nothing was called.
      if (results.length > 0 || attempt >= QUOTA_ATTEMPTS) return results;
    } catch (error) {
      if (attempt >= QUOTA_ATTEMPTS || !/quota/i.test((error as Error).message)) throw error;
    }
    await sleep(QUOTA_WAIT_MS);
  }
}

function median(values: Array<number | null>): number | null {
  const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  return sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)]! : null;
}

async function main(): Promise<void> {
  // The version under test is picked on the command line.
  const live = (await import(pathToFileURL(path.join(LIVE_DIR, "index.ts")).href)) as {
    LiveVoiceSession: typeof LiveVoiceSession;
  };
  if (ON_GROK && !args.spoken) throw new Error("--provider grok needs --spoken");
  const apiKey = process.env.GEMINI_API_KEY ?? (await resolveVaultSecret(GEMINI_KEY));
  if (!apiKey) throw new Error("No Gemini key");
  const only = args.only?.split(",");
  const queue = Array.from({ length: Number(args.repeat) }, () => SCRIPTS)
    .flat()
    .filter((test) => !only || only.some((id) => test.id === id || test.id.startsWith(`${id}-`)));
  const results: CaseResult[] = [];
  const worker = async () => {
    for (let test = queue.shift(); test; test = queue.shift()) {
      if (ON_GROK && grokSeconds > Number(args["max-seconds"])) {
        console.log(`SKIPPED ${test.id}: ${Math.round(grokSeconds)} s of Grok used`);
        continue;
      }
      const script = test;
      const judged = await runWithinQuota(live.LiveVoiceSession, script, apiKey).catch(
        (error: Error) => {
          console.log(`ERROR ${script.id}: ${error.message}`);
          return [];
        },
      );
      results.push(...judged);
      for (const result of judged) {
        console.log(
          [
            `${result.passed ? "PASS" : "FAIL"} ${result.id}${result.why.length ? ` (${result.why.join("; ")})` : ""}`,
            `  audio ${result.firstAudioMs ?? "-"} ms, sent ${result.sendMs ?? "-"} ms, tools ${result.tools.join(" ") || "-"}`,
            `  said: ${result.said}`,
            ...result.sent.map((text) => `  sent: ${text}`),
          ].join("\n"),
        );
      }
    }
  };
  await Promise.all(Array.from({ length: ON_GROK ? 1 : Number(args.concurrency) }, worker));

  const groups = [...new Set(results.map((result) => result.group))];
  for (const group of groups) {
    const own = results.filter((result) => result.group === group);
    console.log(`${group}: ${own.filter((result) => result.passed).length}/${own.length}`);
  }
  console.log(`all: ${results.filter((result) => result.passed).length}/${results.length}`);
  console.log(`median first audio: ${median(results.map((result) => result.firstAudioMs))} ms`);
  console.log(
    `median until the agent has it: ${median(results.map((result) => result.sendMs))} ms`,
  );
  if (ON_GROK) console.log(`Grok connected for ${Math.round(grokSeconds)} s`);
  if (args.out) writeFileSync(args.out, JSON.stringify(results, null, 2));
  process.exit(0);
}

await main();
