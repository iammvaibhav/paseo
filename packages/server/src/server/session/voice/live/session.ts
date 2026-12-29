import { randomUUID } from "node:crypto";
import type pino from "pino";
import { z } from "zod";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "../../../agent/agent-manager.js";
import { Pcm16MonoResampler } from "../../../agent/pcm16-resampler.js";
import { createVoiceMirrorItem } from "../../../agent/voice-mirror.js";
import type { LiveVoiceMode, SessionOutboundMessage } from "../../../messages.js";
import type { ResolveSecret } from "../../../secrets/vault-secret.js";
import { parsePcmRateFromFormat } from "../../../speech/audio.js";
import {
  AgentRelayBatch,
  type AgentRelayDeps,
  LateTexts,
  type RelayDelivery,
  type RelayOutcome,
  type VoiceTask,
} from "./agent-relay.js";
import { AfterSend, type Speech } from "./after-send.js";
import { sendClaimOf } from "./claims.js";
import { MISSING_LIVE_VOICE_KEY_MESSAGE, type LiveVoiceConfig } from "./config.js";
import {
  arrivalLine,
  buildRelayInstruction,
  buildSwitchNote,
  buildSystemInstruction,
  readScreen,
  readSystemTranscript,
  readTranscript,
  searchConversation,
  SWITCH_TRANSCRIPT_CHARS,
  type AgentHeaderInfo,
  type PageReader,
  type ScreenView,
} from "./context.js";
import { scrubSecrets } from "./gemini-protocol.js";
import { isLeakedLine, type SpokenLine } from "./leaked-line.js";
import {
  DUPLICATE_TASK_OUTPUT,
  END_CALL_TOOL,
  NOT_A_SWITCH_OUTPUT,
  REFUSED_SCREEN_OUTPUT,
  REPEATED_SCREEN_OUTPUT,
  screenOutput,
  SELECT_TAB_TOOL,
  liveVoiceToolDeclarations,
  READ_SCREEN_TOOL,
  READ_TRANSCRIPT_TOOL,
  SEARCH_CONVERSATIONS_TOOL,
  SEND_TASK_TOOL,
  SWITCH_AGENT_TOOL,
  SWITCH_BACK_TOOL,
  taskDeliveryOutput,
} from "./tools.js";
import {
  VoiceLiveScreenActionSchema,
  type VoiceLiveScreenAction,
} from "@getpaseo/protocol/messages";
import type { ScreenAnswer } from "./screen-requests.js";
import {
  asksToSwitch,
  choiceOf,
  type SwitchChoice,
  type SwitchCommand,
  switchCommandOf,
} from "./switch-command.js";
import { VoiceLine, type VoiceLineDeps } from "./voice-line.js";
import {
  INPUT_SAMPLE_RATE,
  type ToolAnswerOptions,
  type VoiceCloseInfo,
  type VoiceFunctionCall,
  type VoiceModelConnection,
  type VoiceModelEvent,
  VoiceProviderRefusedError,
} from "./voice-model.js";
import type { LiveSocketFactory } from "./voice-socket.js";
import { formatCallLength } from "./voice-usage.js";

export const MAX_RECONNECT_ATTEMPTS = 3;
/** Lines of this call a stand-in provider gets, since it did not hear them. */
const RECENT_LINES = 16;
export const RECONNECT_BACKOFF_MS = 500;
/** A repeat of the same send_task call within this window is not sent again. */
export const RELAY_DEDUPE_MS = 15_000;
/** After the user lets go of a relay hold, how long the words they were saying may take to arrive. */
export const RELAY_RELEASE_SETTLE_MS = 1_500;
/** A message from the agent waits at most this long for the voice model and the user to pause. */
export const INJECT_MAX_WAIT_MS = 8_000;
/** Hanging up waits this long for a goodbye that has not started, and this long after it. */
export const GOODBYE_WAIT_MS = 5_000;
export const GOODBYE_TAIL_MS = 600;
/** PCM16 mono at 24 kHz. */
const OUTPUT_BYTES_PER_MS = 48;
/** 10 ms of PCM16 mono at 24 kHz: the trailing chunk that tells older clients a group ended. */
const SILENCE_CHUNK_BASE64 = Buffer.alloc(480).toString("base64");
const FATAL_CLOSE_CODES = new Set([1007, 1008]);
const SUMMARIZE_REPLY =
  "Tell the user this now, once, in a few spoken sentences, starting with what matters most. Leave out what you already told them. If it asks the user something, end with that question and stop: they answer it, not you, and you give no hint of the answer.";
/** Comes with every transcript read: next to the text it is about, the model keeps to it. */
const TRANSCRIPT_NOTE =
  "This is what was written, not how things are now. If the user asks how something is going now, or for a fact or reason that is not in here, call send_task instead of answering from this.";
const NOTHING_SENT =
  "[Paseo] You said that you are asking the agent, checking something or will report back, but nothing was sent, so no answer will come. If the user's last words still need the agent, call send_task with them now. Say nothing about this.";
const WORDS_LOST =
  "[Paseo] The user's last words were lost: all that arrived was your own previous sentence. Say in one short sentence that you missed what they said, and ask them to say it again.";
const PASS_ON_UPDATE =
  "The agent wrote this just now. Tell the user what it says, once, in a few spoken sentences, starting with what matters most. Do not repeat the request, and do not say that the agent is still working: they can go on talking to it. If it asks the user something, end with that question and stop: they answer it, not you, and you give no hint of the answer.";
const STILL_WORKING =
  "No answer yet. Say only that the agent is still working on it, in at most six words. Do not repeat the request or guess the answer.";

/** What the user may say to switch, for a call made after the model read a chat or the screen. */
const SWITCH_WORDS =
  /\b(switch|open|go|back|show|hand|talk|speak|connect|take|bring|put|move|transfer|change|tab|next|previous|last|first)\b/i;

const SwitchChoicesSchema = z.array(z.object({ id: z.string(), name: z.string() })).min(1);

/** What comes with a call that was on another host until now. */
export interface LiveHandoff {
  /** What the user wants from this agent, said together with the switch. */
  task?: string;
  /** This agent answered the user while they were with another one. */
  answered?: boolean;
}

export type LiveAgentManager = Pick<
  AgentManager,
  | "getAgent"
  | "fetchTimeline"
  | "appendTimelineItem"
  | "subscribe"
  | "hasInFlightRun"
  | "getLastAssistantMessage"
>;

export interface LiveVoiceDeps {
  agentManager: LiveAgentManager;
  /** The daemon's page store, so pages an agent showed from a file read as text; null without one. */
  pages?: PageReader | null;
  /** Loads the agent when it is not live. Never rewrites its system prompt or reloads its session. */
  loadAgent(agentId: string): Promise<ManagedAgent>;
  dispatchPrompt: AgentRelayDeps["dispatchPrompt"];
  logger: pino.Logger;
  getConfig(): LiveVoiceConfig;
  resolveSecret: ResolveSecret;
  readGrokToken: VoiceLineDeps["readGrokToken"];
  /** Adds a call to the Grok times kept on this host; returns the seconds of the last week. */
  recordGrokCall(seconds: number): Promise<number>;
  /** Does something on the screen of the device the call comes from; absent when it cannot. */
  askScreen?(agentId: string, action: VoiceLiveScreenAction): Promise<ScreenAnswer>;
  emit(message: SessionOutboundMessage): void;
  /** The session ended on its own (a fatal error mid-session): voice mode is off for the socket. */
  onEnded?: () => void;
  socketFactory?: LiveSocketFactory;
  setupTimeoutMs?: number;
}

type LiveState = "idle" | "starting" | "ready" | "reconnecting" | "closed";

/** What went wrong, without anything that looks like a key or a token. */
function messageOf(error: unknown): string {
  return scrubSecrets(error instanceof Error ? error.message : String(error));
}

/** Which tasks a message from the agent is about, so several open ones do not get mixed up. */
function namesOf(tasks: readonly VoiceTask[]): string {
  return tasks.map((task) => `task ${task.id} ("${task.request.slice(0, 200)}")`).join(" and ");
}

function agentHeader(agent: ManagedAgent): AgentHeaderInfo {
  let status: AgentHeaderInfo["status"] = "idle";
  if (agent.pendingPermissions.size > 0) status = "needs permission";
  else if (agent.lifecycle === "running") status = "running";
  return {
    title: agent.config.title ?? null,
    provider: agent.provider,
    model: agent.config.model ?? agent.runtimeInfo?.model ?? null,
    cwd: agent.cwd,
    status,
  };
}

/** Joins words heard after a model turn with a space: Gemini starts a turn's words without one. */
function joinWords(text: string, next: string, afterTurn: boolean): string {
  return afterTurn && /\S$/.test(text) && /^\S/.test(next) ? `${text} ${next}` : text + next;
}

/** The pages a read_transcript call asks for: `pages` when given, else `page`, else page 0. */
function requestedPages(args: Record<string, unknown>): number[] {
  if (Array.isArray(args.pages)) {
    return args.pages.filter((page): page is number => typeof page === "number");
  }
  return typeof args.page === "number" ? [args.page] : [0];
}

/** One spoken conversation with the user, about the agent they are on; owned by one socket. */
export class LiveVoiceSession {
  private state: LiveState = "idle";
  private agentIdValue: string | null = null;
  private modeValue: LiveVoiceMode = "assistant";
  private line: VoiceLine | null = null;
  private systemInstruction = "";
  private connection: VoiceModelConnection | null = null;
  private epoch = 0;
  private resumptionHandle: string | null = null;
  private reconnecting: Promise<void> | null = null;
  /** The connection is being replaced for another mode: its close is expected. */
  private switching = false;

  private readonly callId = randomUUID().slice(0, 8);
  private startedAt = 0;
  /** What was said lately, for a provider that takes over in the middle of the call. */
  private recentLines: string[] = [];
  private turns = 0;
  private tokens = 0;

  // Audio out
  private groupId: string | null = null;
  private chunkIndex = 0;
  private activityOpen = false;
  private resampler: { rate: number; instance: Pcm16MonoResampler } | null = null;

  // Transcripts
  private inputText = "";
  private outputText = "";
  /** The voice's previous line in this call. */
  private lastSpoken: SpokenLine | null = null;
  /** The user's last words never arrived: the voice's own line came in their place. */
  private wordsLost = false;
  /** The user has spoken since the voice model's last finished turn. */
  private heardSinceTurnEnd = false;
  /** A model turn ended since the user's last words: the next ones start a new sentence. */
  private wordsAfterTurn = false;
  /** Since the user's last words a task was sent, or the model was told that it sent none. */
  private actedOnWords = false;
  /** Since a task was sent, until the user or the agent says something. */
  private afterSend: AfterSend | null = null;
  /** What the model last did on the screen, until the user speaks again. */
  private lastScreenCall: string | null = null;

  // Switching agents
  /**
   * The user spoke since a message from an agent or from Paseo went to the model. Only then may the
   * model switch: what an agent writes never does.
   */
  private userAsked = false;
  /** What the user said since the model's last finished turn. */
  private userWords = "";
  /** The model read a chat or the screen since the user spoke. */
  private readSinceUser = false;
  /** The user was asked which agent they mean, so a name is enough of an answer. */
  private askedWhich = false;
  /** Set while the client carries out a switch the user asked for by voice. */
  private askedSwitch: { note: string | null } | null = null;
  private pendingSwitch: Promise<unknown> | null = null;
  /** Late words of a switch that is done: the command is for no agent. */
  private skipWords = false;
  /** Agents that answered while the user was with another one. */
  private readonly answeredAway = new Set<string>();
  /** Relay mode: the agents the user was just asked to choose from. */
  private relayChoices: SwitchChoice[] | null = null;
  /** Relay mode: the model's turn says something from Paseo, which is played. */
  private noticeOpen = false;
  /** Finished voice rows not in an agent's timeline yet: they wait while it has a run in flight. */
  private readonly heldRows = new Map<string, AgentTimelineItem[]>();
  private readonly idleWatches = new Map<string, () => void>();
  private appendChain: Promise<void> = Promise.resolve();

  // Messages to the agent
  /** What the current agent was told since its last reply; null when no reply is pending. */
  private batch: AgentRelayBatch | null = null;
  /** Every batch still owed a reply, a previous agent's included. */
  private readonly batches = new Set<AgentRelayBatch>();
  private readonly headers = new Map<string, AgentHeaderInfo>();
  /** Follows the current agent after its reply. */
  private lateTexts: LateTexts | null = null;
  private lastTask: { key: string; opening: string; at: number } | null = null;
  private taskCount = 0;
  private pendingInjections: string[] = [];
  private injectionTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the audio sent for the current model turn has finished playing, about. */
  private playbackEndsAt = 0;
  /** The end_call being carried out; the call goes on when the user talks over the goodbye. */
  private hangingUp: { epoch: number; call: VoiceFunctionCall; answered: boolean } | null = null;
  private hangUpTimer: ReturnType<typeof setTimeout> | undefined;
  /** The voice model is mid-utterance: it has spoken since its last turn ended. */
  private modelTurnOpen = false;
  /** What the user has on screen in the agent's chat, as the app last reported it. */
  private view: ScreenView | null = null;
  /**
   * Relay mode: "held" keeps collecting the user's words across their pauses; "releasing" sends
   * them once the words being said when the user let go have arrived.
   */
  private relayHold: "off" | "held" | "releasing" = "off";
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: LiveVoiceDeps) {}

  get agentId(): string | null {
    return this.agentIdValue;
  }

  get mode(): LiveVoiceMode {
    return this.modeValue;
  }

  /** The session is starting, running or reconnecting. */
  get isActive(): boolean {
    return this.state !== "idle" && this.state !== "closed";
  }

  /** `handoff`: the call was with an agent on another host until now. */
  async start(
    agentId: string,
    mode: LiveVoiceMode = "assistant",
    handoff?: LiveHandoff,
  ): Promise<void> {
    if (this.state !== "idle") throw new Error("Live voice session already started");
    this.state = "starting";
    this.agentIdValue = agentId;
    this.modeValue = mode;
    try {
      const config = this.deps.getConfig();
      if (!config.apiKey && config.provider === "gemini") {
        throw new Error(MISSING_LIVE_VOICE_KEY_MESSAGE);
      }
      if (!config.enabled) throw new Error("Live voice is turned off on this host");
      this.line = new VoiceLine({ ...this.deps, config });
      this.systemInstruction = await this.buildInstruction();
      this.throwIfStopped();
      const { connection, refusal } = await this.openOrFallBack();
      if (this.isStopped()) {
        connection.close();
        throw new Error("Live voice was stopped while starting");
      }
      this.connection = connection;
      this.state = "ready";
      this.startedAt = Date.now();
      this.emitStatus("ready");
      if (refusal) this.announceFallback(refusal);
      if (handoff) this.arrive(agentId, handoff);
    } catch (error) {
      this.state = "closed";
      throw new Error(messageOf(error), { cause: error });
    }
  }

  /**
   * Moves a running session to another mode on a fresh connection, since a mode is a
   * different system instruction and tool set. A reply the agent still owes carries over, and is
   * spoken only in assistant mode.
   */
  async setMode(mode: LiveVoiceMode): Promise<void> {
    if (mode === this.modeValue) return;
    if (this.state !== "ready")
      throw new Error("Live voice is reconnecting; try again in a moment");
    const agentId = this.agentIdValue!;
    this.switching = true;
    this.state = "reconnecting";
    this.emitStatus("reconnecting");
    const previous = this.connection;
    this.connection = null;
    previous?.close();
    this.finishAudioGroup();
    this.activityOpen = false;
    // The old connection's turn never completes.
    this.modelTurnOpen = false;
    this.endPendingSpeech();
    this.modeValue = mode;
    this.resumptionHandle = null;
    this.deps.logger.info({ agentId, mode }, "live_voice.mode_switch");
    try {
      this.systemInstruction = await this.buildInstruction();
      const { connection, refusal } = await this.openOrFallBack();
      if (!this.takeConnection(connection)) return;
      if (refusal) this.announceFallback(refusal);
    } catch (error) {
      const message = messageOf(error);
      this.fatal(`Live voice could not switch modes: ${message}`);
      throw new Error(message, { cause: error });
    } finally {
      this.switching = false;
    }
  }

  /** `takingOver`: another provider had the call until now, so this one is told what was said. */
  private async buildInstruction(takingOver = false): Promise<string> {
    const agentId = this.agentIdValue!;
    const header = this.rememberAgent(agentId, await this.deps.loadAgent(agentId));
    if (this.modeValue === "relay") return buildRelayInstruction({ header });
    const transcript = await readSystemTranscript(
      this.deps.agentManager,
      this.deps.pages ?? null,
      agentId,
    );
    return buildSystemInstruction({
      header,
      transcript,
      saidSoFar: takingOver ? this.recentLines : [],
      hasScreen: this.deps.askScreen !== undefined,
    });
  }

  private rememberAgent(agentId: string, agent: ManagedAgent): AgentHeaderInfo {
    const header = agentHeader(agent);
    this.headers.set(agentId, header);
    return header;
  }

  private nameOf(agentId: string): string {
    return this.headers.get(agentId)?.title?.trim() || "the other agent";
  }

  /** The first words on this host: where the user is now. A task said with the switch goes out. */
  private arrive(agentId: string, { task, answered }: LiveHandoff): void {
    this.tell(arrivalLine(this.headers.get(agentId)!, answered === true));
    if (task) this.sendWithSwitch(task);
  }

  private sendWithSwitch(request: string): void {
    const agentId = this.agentIdValue!;
    if (this.modeValue === "relay") {
      this.dispatchRelayWords(agentId, request);
      return;
    }
    this.taskCount += 1;
    this.sendTask(agentId, { id: this.taskCount, request }).catch((error: unknown) => {
      this.inject(
        `[Paseo] "${request}" was not sent, the agent could not be reached: ${messageOf(error)}. Tell the user in one short sentence.`,
      );
    });
  }

  /**
   * Moves the conversation to another agent on this host. The connection and everything
   * said so far stay, and from now on the tools work on the new agent. What was said about the
   * previous agent is saved into its chat; of a reply it still owes, the user hears that it came.
   */
  async switchAgent(agentId: string): Promise<void> {
    if (agentId === this.agentIdValue) return;
    if (this.state === "reconnecting" && this.reconnecting) await this.reconnecting;
    if (this.state !== "ready") {
      throw new Error("Live voice is reconnecting; try again in a moment");
    }
    const agent = await this.deps.loadAgent(agentId);
    if (this.isStopped()) return;
    const previous = this.agentIdValue;
    const asked = this.askedSwitch;
    if (asked) this.dropWords();
    else if (this.modeValue === "relay" && previous) {
      this.dispatchRelayWords(previous, this.takeRelayWords());
    }
    this.endPendingSpeech();
    this.agentIdValue = agentId;
    const header = this.rememberAgent(agentId, agent);
    this.view = null;
    this.lateTexts?.stop();
    this.batch = [...this.batches].find((batch) => batch.agentId === agentId) ?? null;
    this.lastTask = null;
    this.deps.logger.info(
      { from: previous, agentId, mode: this.modeValue },
      "live_voice.agent_switch",
    );
    this.emitReadyOrAsking();
    const answered = this.answeredAway.delete(agentId);
    if (this.modeValue === "relay") {
      this.tell(arrivalLine(header, false));
      return;
    }
    const transcript = await readSystemTranscript(
      this.deps.agentManager,
      this.deps.pages ?? null,
      agentId,
      SWITCH_TRANSCRIPT_CHARS,
    );
    if (this.isStopped() || this.agentIdValue !== agentId) return;
    const note = buildSwitchNote({ header, transcript, answered });
    if (asked) asked.note = note;
    else this.inject(note);
  }

  /** Forgets what the user just said, and what of it is still being written down. */
  private dropWords(): void {
    this.inputText = "";
    this.skipWords = true;
  }

  /** What the user has on screen in the agent's chat; reports about another agent are dropped. */
  setView(agentId: string, view: ScreenView): void {
    if (agentId === this.agentIdValue) this.view = view;
  }

  /**
   * Relay mode: while held, the user's words collect across their pauses instead of going to the
   * agent at each one. Letting go sends everything said, once the last words have arrived.
   */
  setRelayHold(agentId: string, held: boolean): void {
    if (agentId !== this.agentIdValue || this.modeValue !== "relay" || this.state !== "ready") {
      return;
    }
    if (held) {
      this.clearReleaseTimer();
      this.relayHold = "held";
      return;
    }
    if (this.relayHold !== "held") return;
    if (!this.heardSinceTurnEnd && !this.activityOpen && !this.modelTurnOpen) {
      this.finishRelease();
      return;
    }
    // End the user's turn now, then send once the words being said arrive with it.
    this.relayHold = "releasing";
    this.connection?.endAudio();
    this.releaseTimer = setTimeout(() => this.finishRelease(), RELAY_RELEASE_SETTLE_MS);
  }

  private finishRelease(): void {
    this.clearReleaseTimer();
    this.relayHold = "off";
    this.sendRelayWords();
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
  }

  private isStopped(): boolean {
    return this.state === "closed";
  }

  private throwIfStopped(): void {
    if (this.isStopped()) throw new Error("Live voice was stopped while starting");
  }

  private async openConnection(handle: string | null): Promise<VoiceModelConnection> {
    const epoch = this.epoch + 1;
    const relay = this.modeValue === "relay";
    const connection = await this.line!.connect(
      {
        systemInstruction: this.systemInstruction,
        tools: relay ? [] : liveVoiceToolDeclarations(this.deps.askScreen !== undefined),
        resumptionHandle: handle,
        audible: !relay,
      },
      {
        onEvent: (event) => this.onEvent(epoch, event),
        onClose: (info) => this.onSocketClose(epoch, info),
      },
    );
    this.epoch = epoch;
    return connection;
  }

  /** Opens a fresh connection; when Grok cannot be used, to Gemini, with the reason. */
  private async openOrFallBack(): Promise<{
    connection: VoiceModelConnection;
    refusal: string | null;
  }> {
    try {
      return { connection: await this.openConnection(null), refusal: null };
    } catch (error) {
      if (this.isStopped() || !this.line!.fallBack()) throw error;
      return { connection: await this.openConnection(null), refusal: messageOf(error) };
    }
  }

  /** The new connection carries the call from here on. False when the call ended meanwhile. */
  private takeConnection(connection: VoiceModelConnection): boolean {
    if (this.isStopped()) {
      connection.close();
      return false;
    }
    this.connection = connection;
    this.state = "ready";
    this.emitReadyOrAsking();
    this.flushInjections();
    return true;
  }

  /** The user picked Grok and hears Gemini: say so in the call and in the chat. */
  private announceFallback(reason: string): void {
    this.deps.logger.warn({ agentId: this.agentIdValue, reason }, "live_voice.fallback");
    this.addNotice(
      "warning",
      `Grok voice is not available: ${reason}. Gemini took over this call.`,
    );
    this.inject(
      `[Paseo] Grok voice is not available: ${reason}. You are Gemini and take over this call. Tell the user so in one short sentence.`,
    );
  }

  /** A line about the call itself in the agent's chat. */
  private addNotice(level: "info" | "warning", message: string): void {
    const agentId = this.agentIdValue!;
    const rows = this.heldRows.get(agentId) ?? [];
    rows.push({ type: "notification", level, message });
    this.heldRows.set(agentId, rows);
    if (!this.isStopped()) void this.appendHeldRows(agentId, false);
  }

  // ---- inbound from the app -------------------------------------------------------------

  handleAudioChunk(audioBase64: string, format: string, isLast: boolean): void {
    const connection = this.connection;
    if (this.state !== "ready" || !connection) return;
    if (isLast) {
      connection.endAudio();
      return;
    }
    if (!format.toLowerCase().includes("pcm")) return;
    const rate = parsePcmRateFromFormat(format, INPUT_SAMPLE_RATE) ?? INPUT_SAMPLE_RATE;
    let data = audioBase64;
    if (rate !== INPUT_SAMPLE_RATE) {
      if (this.resampler?.rate !== rate) {
        this.resampler = {
          rate,
          instance: new Pcm16MonoResampler({ inputRate: rate, outputRate: INPUT_SAMPLE_RATE }),
        };
      }
      const pcm = Buffer.from(audioBase64, "base64");
      if (pcm.length % 2 !== 0) return;
      const resampled = this.resampler.instance.processChunk(pcm);
      if (resampled.length === 0) return;
      data = resampled.toString("base64");
    }
    if (data.length > 0) connection.sendAudio(data);
  }

  // ---- events from the voice model ------------------------------------------------------

  private onEvent(epoch: number, event: VoiceModelEvent): void {
    if (epoch !== this.epoch || this.isStopped() || this.switching) return;
    this.tokens += event.tokens;
    if (event.warning) {
      this.deps.logger.warn(
        { provider: this.line!.provider, warning: event.warning },
        "live_voice.warning",
      );
    }
    if (event.resumptionHandle?.resumable) this.resumptionHandle = event.resumptionHandle.newHandle;
    if (event.goAway && this.resumptionHandle) void this.reconnect("go_away");
    if (event.voiceActivity) this.onVoiceActivity(event.voiceActivity);
    this.onContent(event);
    if (event.interrupted) {
      this.playbackEndsAt = 0;
      this.cancelHangUp();
      this.finishAudioGroup();
      if (!this.activityOpen) {
        this.emitInputState(true);
        this.emitInputState(false);
      }
      this.endModelTurn(false);
    }
    if (event.turnComplete) {
      this.turns += 1;
      this.speakHeld();
      this.finishAudioGroup();
      this.endModelTurn(true);
    }
    for (const call of event.toolCalls) {
      void this.handleToolCall(epoch, call).catch((error: unknown) => {
        this.deps.logger.warn({ err: error, tool: call.name }, "live_voice.tool_call.failed");
        this.respond(epoch, call, { error: messageOf(error) });
      });
    }
  }

  private onVoiceActivity(kind: "start" | "end"): void {
    this.activityOpen = kind === "start";
    if (this.activityOpen) {
      this.afterSend = null;
      this.lastScreenCall = null;
      this.userAsked = true;
      this.readSinceUser = false;
      this.skipWords = false;
    }
    this.emitInputState(this.activityOpen);
    if (!this.activityOpen) this.flushInjections();
  }

  /**
   * What the model said and heard in this event: audio to play and both transcriptions. Relay
   * mode is silent: the voice model answers the user's words only to end its turn ("Sent."), which
   * is when Paseo sends them on, and that answer is never played.
   */
  private onContent(event: VoiceModelEvent): void {
    if (event.audioChunks.length > 0 || event.outputTranscription) this.modelTurnOpen = true;
    if (event.inputTranscription && !this.skipWords) {
      this.userAsked = true;
      if (!this.heardSinceTurnEnd) this.userWords = "";
      this.userWords += event.inputTranscription;
      this.inputText = joinWords(this.inputText, event.inputTranscription, this.wordsAfterTurn);
      this.wordsAfterTurn = false;
      if (!this.heardSinceTurnEnd) this.actedOnWords = false;
      this.heardSinceTurnEnd = true;
    }
    const speech = { audioChunks: event.audioChunks, text: event.outputTranscription ?? "" };
    this.speak(this.afterSend?.take(speech) ?? speech);
  }

  private speak({ audioChunks, text }: Speech): void {
    if (this.modeValue === "assistant" || this.noticeOpen) {
      for (const chunk of audioChunks) this.emitAudioChunk(chunk);
    }
    // A sentence that starts after a tool call comes without the space before it.
    const startsSentence = /[.!?…]$/.test(this.outputText) && /^\p{Lu}/u.test(text);
    this.outputText += startsSentence ? ` ${text}` : text;
  }

  private speakHeld(): void {
    const held = this.afterSend?.endTurn();
    if (held) this.speak(held);
  }

  /** `complete`: the voice model finished its turn rather than being interrupted. */
  private endModelTurn(complete: boolean): void {
    this.afterSend?.endTurn();
    this.modelTurnOpen = false;
    this.wordsAfterTurn = true;
    this.noticeOpen = false;
    if (complete) {
      this.heardSinceTurnEnd = false;
      // The model's turn can be over before the switch it asked for is.
      if (!this.pendingSwitch) this.skipWords = false;
    }
    if (this.modeValue === "relay") this.endRelayTurn(complete);
    else {
      if (complete) this.checkSendClaim(this.outputText);
      const spoken = this.outputText.trim();
      void this.flushTranscripts();
      if (complete) this.askForLostWords();
      if (spoken) this.lastSpoken = { text: spoken, cutOff: !complete };
    }
    this.flushInjections();
  }

  /** Has the user asked again, unless the words did reach the voice and it sent them on. */
  private askForLostWords(): void {
    if (!this.wordsLost) return;
    this.wordsLost = false;
    if (this.actedOnWords) return;
    this.actedOnWords = true;
    this.inject(WORDS_LOST);
  }

  /**
   * The model says "I'm asking the agent", "I've told it" or "I'll tell you when it is done"
   * without calling send_task, most of all late in a call. Then it is told so, once for each thing
   * the user says. With a task open,
   * "I've asked" may well be about that one.
   */
  private checkSendClaim(said: string): void {
    if (this.actedOnWords) return;
    const claim = sendClaimOf(said);
    if (claim === null || (claim !== "sending" && this.batches.size > 0)) return;
    this.actedOnWords = true;
    this.deps.logger.info({ agentId: this.agentIdValue, claim }, "live_voice.claim_corrected");
    this.inject(NOTHING_SENT);
  }

  /**
   * Relay mode: the voice model only acknowledges, so its words are dropped, and the user's words
   * go to the agent untouched once the model's turn completes. An interruption means the user is
   * still talking, and a hold means they are not done, so their words keep collecting.
   */
  private endRelayTurn(complete: boolean): void {
    this.outputText = "";
    if (!complete || this.relayHold === "held") return;
    if (this.relayHold === "releasing") {
      this.finishRelease();
      return;
    }
    this.sendRelayWords();
  }

  /**
   * Relay mode: the user's words, as they said them, go to the agent; nothing comes back. A switch
   * is for Paseo, and what is said while it runs is for the agent it leads to.
   */
  private sendRelayWords(): void {
    const text = this.takeRelayWords();
    if (!text || this.takeRelayCommand(text)) return;
    if (!this.pendingSwitch) this.dispatchRelayWords(this.agentIdValue!, text);
    else void this.pendingSwitch.then(() => this.dispatchRelayWords(this.agentIdValue!, text));
  }

  private takeRelayWords(): string {
    const text = this.inputText.trim();
    this.inputText = "";
    return text;
  }

  /** True when the words were a switch, or the answer to which agent the user means. */
  private takeRelayCommand(text: string): boolean {
    if (!this.deps.askScreen) return false;
    const choices = this.relayChoices;
    this.relayChoices = null;
    const command = switchCommandOf(text);
    if (command) {
      void this.relaySwitch(command);
      return true;
    }
    const choice = choices ? choiceOf(text, choices) : null;
    if (choice === "unclear") {
      this.askRelayChoice(choices!);
      return true;
    }
    if (!choice) return false;
    void this.relaySwitch({ name: choice.id });
    return true;
  }

  private async relaySwitch(command: SwitchCommand): Promise<void> {
    const answer = await this.askSwitch({ kind: "open_agent", ...command });
    if (this.isStopped() || answer.status === "opened") return;
    const agents = SwitchChoicesSchema.safeParse(answer.agents);
    if (answer.status === "several" && agents.success) {
      this.askRelayChoice(agents.data);
      return;
    }
    const wanted = typeof answer.name === "string" ? answer.name : "That agent";
    const stay = `You stay with ${this.nameOf(this.agentIdValue!)}.`;
    const lines: Record<string, string> = {
      already_open: `You're already with ${wanted}.`,
      none: `I found no such agent, and nothing was sent. ${stay}`,
      nothing_to_go_back_to: "There is no earlier agent to go back to.",
      archived: `${wanted} is archived. ${stay}`,
      host_offline: `The host of ${wanted} is offline. ${stay}`,
      no_voice: `The host of ${wanted} has no live voice. ${stay}`,
    };
    this.tell(`Say only: "${lines[answer.status] ?? `The switch did not work. ${stay}`}"`);
  }

  private askRelayChoice(choices: SwitchChoice[]): void {
    this.relayChoices = choices;
    this.tell(`Say only: "Which one: ${choices.map(({ name }) => name).join(", or ")}?"`);
  }

  private dispatchRelayWords(agentId: string, text: string): void {
    if (!text || this.isStopped()) return;
    void this.deps
      .dispatchPrompt({ agentId, prompt: text, messageId: randomUUID() })
      .catch((error: unknown) => {
        this.deps.logger.warn({ err: error, agentId }, "live_voice.relay.dispatch_failed");
      });
  }

  private onSocketClose(epoch: number, info: VoiceCloseInfo): void {
    if (epoch !== this.epoch || this.isStopped() || this.switching) return;
    const message = `Live voice connection closed (code ${info.code}${info.reason ? `: ${info.reason}` : ""})`;
    if (!FATAL_CLOSE_CODES.has(info.code) && this.resumptionHandle) {
      void this.reconnect("closed");
    } else if (this.line!.fallBack()) {
      void this.reconnect("refused", `the connection closed (code ${info.code})`);
    } else {
      this.fatal(message);
    }
  }

  // ---- reconnect ------------------------------------------------------------------------

  private reconnect(
    reason: "go_away" | "closed" | "refused",
    refusal: string | null = null,
  ): Promise<void> {
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = this.runReconnect(reason, refusal).finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  /** `refusal`: why Grok is not tried again, once the line fell back to Gemini. */
  private async runReconnect(reason: string, refusal: string | null): Promise<void> {
    const agentId = this.agentIdValue!;
    this.state = "reconnecting";
    this.emitStatus("reconnecting");
    const previous = this.connection;
    this.connection = null;
    previous?.close();
    this.finishAudioGroup();
    this.activityOpen = false;
    this.modelTurnOpen = false;
    // A resumed connection is the same conversation: relay mode keeps collecting the user's words.
    if (this.modeValue === "relay") this.outputText = "";
    else void this.flushTranscripts();
    this.deps.logger.info({ agentId, reason }, "live_voice.reconnecting");
    let lastError = refusal;
    if (refusal === null) {
      lastError = await this.tryReconnect();
      if (lastError === null || this.isStopped()) return;
    }
    if (refusal === null && !this.line!.fallBack()) {
      this.fatal(`Live voice could not reconnect: ${lastError}`);
      return;
    }
    // Another provider did not hear the call: it starts from the transcript and what was said.
    this.resumptionHandle = null;
    try {
      this.systemInstruction = await this.buildInstruction(true);
      if (this.takeConnection(await this.openConnection(null))) {
        this.announceFallback(lastError ?? "it did not answer");
      }
    } catch (error) {
      this.fatal(`Live voice could not reconnect: ${messageOf(error)}`);
    }
  }

  /** Resumes the conversation on a new connection; null once it runs, else the last error. */
  private async tryReconnect(): Promise<string | null> {
    let lastError = "";
    for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, RECONNECT_BACKOFF_MS));
      if (this.isStopped()) return lastError;
      try {
        this.takeConnection(await this.openConnection(this.resumptionHandle));
        return null;
      } catch (error) {
        lastError = messageOf(error);
        this.deps.logger.warn(
          { agentId: this.agentIdValue, attempt, err: lastError },
          "live_voice.reconnect_failed",
        );
        // A refusal stands: never knock again.
        if (error instanceof VoiceProviderRefusedError) break;
      }
    }
    return lastError;
  }

  // ---- audio out ------------------------------------------------------------------------

  private emitAudioChunk(audio: string): void {
    const durationMs = (audio.length * 3) / 4 / OUTPUT_BYTES_PER_MS;
    this.playbackEndsAt = Math.max(this.playbackEndsAt, Date.now()) + durationMs;
    this.groupId ??= randomUUID();
    this.deps.emit({
      type: "audio_output",
      payload: {
        audio,
        format: "pcm",
        id: randomUUID(),
        isVoiceMode: true,
        groupId: this.groupId,
        chunkIndex: this.chunkIndex++,
        isLastChunk: false,
        stream: true,
      },
    });
  }

  private finishAudioGroup(): void {
    if (this.groupId && this.chunkIndex > 0) {
      this.deps.emit({
        type: "audio_output",
        payload: {
          audio: SILENCE_CHUNK_BASE64,
          format: "pcm",
          id: randomUUID(),
          isVoiceMode: true,
          groupId: this.groupId,
          chunkIndex: this.chunkIndex,
          isLastChunk: true,
          stream: true,
        },
      });
    }
    this.groupId = null;
    this.chunkIndex = 0;
  }

  private emitInputState(isSpeaking: boolean): void {
    this.deps.emit({ type: "voice_input_state", payload: { isSpeaking } });
  }

  private emitStatus(state: "ready" | "asking_agent" | "reconnecting" | "error", message?: string) {
    this.deps.emit({
      type: "voice.live.status",
      payload: {
        agentId: this.agentIdValue!,
        state,
        message: message ?? null,
        mode: this.modeValue,
        ...(this.line ? { provider: this.line.provider } : {}),
      },
    });
  }

  private emitReadyOrAsking(): void {
    const owed = [...this.batches].some(
      (batch) => batch.isOwed && batch.agentId === this.agentIdValue,
    );
    this.emitStatus(owed ? "asking_agent" : "ready");
  }

  // ---- transcripts ----------------------------------------------------------------------

  /**
   * What was heard and said but not handled yet, when the mode or the agent changes. Assistant
   * mode saves it as voice rows; relay mode drops it, since only a finished turn goes to the agent.
   */
  private endPendingSpeech(): void {
    this.clearReleaseTimer();
    this.relayHold = "off";
    this.heardSinceTurnEnd = false;
    if (this.modeValue === "relay") {
      this.inputText = "";
      this.outputText = "";
      return;
    }
    void this.flushTranscripts();
  }

  /**
   * Queues what was heard and said since the last flush, the user's words first, for the current
   * agent, and appends it once that agent has no run in flight: rows written into a running turn
   * would split the agent's streamed reply around them and sit inside its turn. `force` (session
   * end) writes them now.
   */
  private flushTranscripts(force = false): Promise<void> {
    const agentId = this.agentIdValue;
    const user = this.inputText.trim();
    const model = this.outputText.trim();
    this.inputText = "";
    this.outputText = "";
    if (!agentId) return this.appendChain;
    const rows = this.heldRows.get(agentId) ?? [];
    if (isLeakedLine(user, this.lastSpoken)) {
      this.wordsLost = true;
      this.deps.logger.warn({ agentId }, "live_voice.words_lost");
    } else if (user) {
      rows.push(createVoiceMirrorItem("user", user, this.callId));
      this.recentLines.push(`User: ${user}`);
    }
    if (model) {
      rows.push(createVoiceMirrorItem("assistant", model, this.callId));
      this.recentLines.push(`You: ${model}`);
    }
    this.recentLines = this.recentLines.slice(-RECENT_LINES);
    if (rows.length > 0) this.heldRows.set(agentId, rows);
    return this.appendHeldRows(agentId, force);
  }

  /** Saves what the user said so far, leaving the sentence the voice model is in the middle of. */
  private flushUserWords(): Promise<void> {
    const model = this.outputText;
    this.outputText = "";
    const flushed = this.flushTranscripts();
    this.outputText = model;
    return flushed;
  }

  private appendHeldRows(agentId: string, force: boolean): Promise<void> {
    const rows = this.heldRows.get(agentId);
    if (!rows || rows.length === 0) return this.appendChain;
    if (!force && this.deps.agentManager.hasInFlightRun(agentId)) {
      this.appendWhenIdle(agentId);
      return this.appendChain;
    }
    this.idleWatches.get(agentId)?.();
    this.idleWatches.delete(agentId);
    this.heldRows.delete(agentId);
    this.appendChain = this.appendChain.then(() => this.appendItems(agentId, rows));
    return this.appendChain;
  }

  private appendWhenIdle(agentId: string): void {
    if (this.idleWatches.has(agentId)) return;
    const stop = this.deps.agentManager.subscribe(
      (event) => {
        if (event.type !== "agent_state" || this.deps.agentManager.hasInFlightRun(agentId)) return;
        void this.appendHeldRows(agentId, false);
      },
      { agentId, replayState: false },
    );
    this.idleWatches.set(agentId, stop);
  }

  private async appendItems(agentId: string, items: AgentTimelineItem[]): Promise<void> {
    for (const item of items) {
      try {
        // An idle agent can be unloaded during the call; its chat only takes rows while loaded.
        if (!this.deps.agentManager.getAgent(agentId)) await this.deps.loadAgent(agentId);
        await this.deps.agentManager.appendTimelineItem(agentId, item);
      } catch (error) {
        this.deps.logger.warn({ err: error, agentId }, "live_voice.transcript_append_failed");
      }
    }
  }

  // ---- tools ----------------------------------------------------------------------------

  private respond(
    epoch: number,
    call: VoiceFunctionCall,
    output: Record<string, unknown>,
    options: ToolAnswerOptions = { nonBlocking: false },
  ): boolean {
    if (epoch !== this.epoch) return false;
    return this.connection?.answerTool(call, output, options) ?? false;
  }

  private async handleToolCall(epoch: number, call: VoiceFunctionCall): Promise<void> {
    const agentId = this.agentIdValue!;
    const shownPages = this.deps.pages ?? null;
    this.deps.logger.info({ agentId, tool: call.name }, "live_voice.tool_call");
    if (call.name === SEND_TASK_TOOL) {
      await this.handleSendTask(epoch, call);
      return;
    }
    if (
      call.name === READ_TRANSCRIPT_TOOL ||
      call.name === READ_SCREEN_TOOL ||
      call.name === SEARCH_CONVERSATIONS_TOOL
    ) {
      this.readSinceUser = true;
    }
    if (call.name === READ_TRANSCRIPT_TOOL) {
      const read = await readTranscript(this.deps.agentManager, shownPages, agentId, {
        from: call.args.from === "start" ? "start" : "latest",
        pages: requestedPages(call.args),
      });
      const screen = await this.screenPages(agentId);
      const openTasks = [...this.batches]
        .filter((batch) => batch.isOwed && batch.agentId === agentId)
        .flatMap((batch) => batch.tasks);
      this.respond(epoch, call, {
        ...read,
        agentStatus: this.agentStatus(agentId),
        openTasks,
        screen,
        note: TRANSCRIPT_NOTE,
      });
      return;
    }
    if (call.name === READ_SCREEN_TOOL) {
      const [screen, open] = await Promise.all([
        readScreen(this.deps.agentManager, shownPages, agentId, this.view),
        this.deps.askScreen?.(agentId, { kind: "list_tabs" }),
      ]);
      const { status: _status, ...tabs } = open ?? { status: "" };
      this.respond(epoch, call, { ...screen, ...tabs, agentStatus: this.agentStatus(agentId) });
      return;
    }
    if (call.name === SEARCH_CONVERSATIONS_TOOL) {
      const { query, days_back: daysBack } = call.args;
      if (typeof query !== "string" || !query.trim()) {
        this.respond(epoch, call, { error: "search_conversations needs a query" });
        return;
      }
      const found = await searchConversation(this.deps.agentManager, agentId, {
        query,
        daysBack: typeof daysBack === "number" && daysBack > 0 ? daysBack : null,
      });
      this.respond(epoch, call, { ...found });
      return;
    }
    if (
      call.name === SWITCH_AGENT_TOOL ||
      call.name === SWITCH_BACK_TOOL ||
      call.name === SELECT_TAB_TOOL
    ) {
      await this.handleScreenCall(epoch, call);
      return;
    }
    if (call.name === END_CALL_TOOL) {
      this.handleEndCall(epoch, call);
      return;
    }
    this.respond(epoch, call, { error: `Unknown tool ${call.name}` });
  }

  /** Why the model may not do this now: nobody asked for it, or the words were for an agent. */
  private refuseScreenCall(
    kind: VoiceLiveScreenAction["kind"],
  ): { output: { status: string; note: string }; silent: boolean } | null {
    if (!this.userAsked || (this.readSinceUser && !SWITCH_WORDS.test(this.userWords))) {
      return { output: REFUSED_SCREEN_OUTPUT, silent: true };
    }
    if (kind === "open_agent" && !this.askedWhich && !asksToSwitch(this.userWords)) {
      return { output: NOT_A_SWITCH_OUTPUT, silent: false };
    }
    return null;
  }

  private async handleScreenCall(epoch: number, call: VoiceFunctionCall): Promise<void> {
    const kind = call.name === SELECT_TAB_TOOL ? "select_tab" : "open_agent";
    const action = VoiceLiveScreenActionSchema.safeParse({
      ...call.args,
      kind,
      ...(call.name === SWITCH_BACK_TOOL ? { back: true } : {}),
    });
    if (!action.success || !this.deps.askScreen) {
      this.respond(epoch, call, { error: `${call.name} cannot do this` });
      return;
    }
    const refusal = this.refuseScreenCall(kind);
    if (refusal) {
      this.deps.logger.info({ kind, note: refusal.output.note }, "live_voice.screen_refused");
      this.respond(epoch, call, refusal.output, { nonBlocking: true, silent: refusal.silent });
      return;
    }
    // "Switch me back" and "switch me back to Wren": which of the two it is, the words say.
    const said = kind === "open_agent" ? switchCommandOf(this.userWords) : null;
    if (said && "back" in said) {
      action.data.back = true;
      delete action.data.name;
    } else if (said && action.data.back) {
      delete action.data.back;
      action.data.name = said.name;
    }
    // A repeated "next tab" would skip one, and a late one would undo what the user did since.
    const key = JSON.stringify(action.data);
    if (this.lastScreenCall === key) {
      this.deps.logger.info({ kind }, "live_voice.screen_repeat");
      this.respond(epoch, call, { ...REPEATED_SCREEN_OUTPUT }, { nonBlocking: true, silent: true });
      return;
    }
    this.lastScreenCall = key;
    const answer = await this.askSwitch(action.data);
    // The call can be on another host now, where the voice goes on.
    if (this.isStopped()) return;
    this.askedWhich = answer.status === "several" || answer.status === "none";
    // COMPAT(liveVoiceHandoff): an app from before 2026-12-29 moves the call only after it answered,
    // and then a message says where the user is; remove `silent` after 2027-06-29.
    this.respond(epoch, call, screenOutput(answer, answer.note), {
      nonBlocking: true,
      silent: answer.callFollows === true && answer.note === null,
    });
    if (answer.note && action.data.task) {
      this.afterSend ??= new AfterSend();
      this.sendWithSwitch(action.data.task);
    }
  }

  /** `note`: who the call is with now, when the client moved it. */
  private async askSwitch(
    action: VoiceLiveScreenAction,
  ): Promise<ScreenAnswer & { note: string | null }> {
    const asked: { note: string | null } = { note: null };
    this.askedSwitch = asked;
    // "Switch me to Wren" is said to Paseo: it goes into no agent's chat, however this ends.
    if (action.kind === "open_agent") this.dropWords();
    const pending = this.deps.askScreen!(this.agentIdValue!, action);
    this.pendingSwitch = pending;
    try {
      const answer = await pending;
      this.deps.logger.info(
        { kind: action.kind, back: action.back, status: answer.status },
        "live_voice.screen",
      );
      return { ...answer, note: asked.note };
    } finally {
      this.askedSwitch = null;
      this.pendingSwitch = null;
    }
  }

  private agentStatus(agentId: string): AgentHeaderInfo["status"] {
    const agent = this.deps.agentManager.getAgent(agentId);
    return agent ? agentHeader(agent).status : "idle";
  }

  /** The pages, counted from the latest, on the user's screen; null when the app never said. */
  private async screenPages(
    agentId: string,
  ): Promise<{ atLatest: boolean; pages: number[] } | null> {
    const view = this.view;
    if (!view) return null;
    if (view.atLatest || view.seq === null) return { atLatest: true, pages: [0] };
    const screen = await readScreen(this.deps.agentManager, this.deps.pages ?? null, agentId, view);
    return { atLatest: screen.atLatest, pages: screen.pages };
  }

  /** The model sometimes repeats a call; a repeat within a few seconds is not sent twice. */
  private isRepeatedTask(request: string): boolean {
    const key = request.replace(/\s+/g, " ").toLowerCase();
    const opening = /^[^.!?]*[.!?]?/.exec(key)![0];
    const now = Date.now();
    const last = this.lastTask;
    // Before the user says more, the repeat may come with other words after the same first sentence.
    const isSame = last && (last.key === key || (this.afterSend && last.opening === opening));
    const repeated = Boolean(isSame) && now - last!.at < RELAY_DEDUPE_MS;
    this.lastTask = { key, opening, at: now };
    return repeated;
  }

  /** send_task: sent at once, answered at once with how it was delivered. */
  private async handleSendTask(epoch: number, call: VoiceFunctionCall): Promise<void> {
    const request = typeof call.args.request === "string" ? call.args.request.trim() : "";
    if (!request) {
      this.respond(epoch, call, { error: "Nothing was sent: send_task needs a request" });
      return;
    }
    this.actedOnWords = true;
    if (this.isRepeatedTask(request)) {
      this.respond(epoch, call, { ...DUPLICATE_TASK_OUTPUT }, { nonBlocking: true, silent: true });
      return;
    }
    // Said after a switch that is still running, it is for the agent that one leads to.
    if (this.pendingSwitch) await this.pendingSwitch;
    if (this.isStopped()) return;
    const agentId = this.agentIdValue!;
    // The agent gets the conversation with the task, so the user's words go into its chat first.
    // The sentence the model says around the call is still being spoken; it follows when it is done.
    await this.flushUserWords();
    if (this.isStopped()) return;
    this.taskCount += 1;
    const task = { id: this.taskCount, request };
    let delivery: RelayDelivery;
    try {
      delivery = await this.sendTask(agentId, task);
    } catch (error) {
      this.lastTask = null;
      const reason = messageOf(error);
      this.respond(
        epoch,
        call,
        { error: `Not sent, the agent could not be reached: ${reason}. Tell the user.` },
        { nonBlocking: true },
      );
      return;
    }
    this.afterSend ??= new AfterSend();
    this.respond(epoch, call, taskDeliveryOutput(task.id, delivery), {
      nonBlocking: true,
      silent: true,
    });
  }

  /**
   * end_call: hangs up once the goodbye has played. The model may call before, while or after it
   * says goodbye, so the end of the audio sent so far is only known once its turn is over.
   */
  private handleEndCall(epoch: number, call: VoiceFunctionCall): void {
    const goodbyeStarted = this.modelTurnOpen && this.playbackEndsAt > 0;
    this.hangingUp = { epoch, call, answered: !goodbyeStarted };
    if (!goodbyeStarted) {
      this.respond(epoch, call, { status: "ending", note: "Say goodbye now, in a few words." });
    }
    clearTimeout(this.hangUpTimer);
    this.hangUpTimer = setTimeout(
      () => this.hangUpAfterPlayback(),
      goodbyeStarted ? GOODBYE_TAIL_MS : GOODBYE_WAIT_MS,
    );
  }

  private hangUpAfterPlayback(): void {
    const left = this.playbackEndsAt + GOODBYE_TAIL_MS - Date.now();
    if (left <= 0) this.hangUp();
    else this.hangUpTimer = setTimeout(() => this.hangUpAfterPlayback(), left);
  }

  private cancelHangUp(): void {
    clearTimeout(this.hangUpTimer);
    const ending = this.hangingUp;
    this.hangingUp = null;
    if (!ending || ending.answered) return;
    const note = "The user went on talking, so the call goes on.";
    this.respond(ending.epoch, ending.call, { status: "cancelled", note }, { nonBlocking: true });
  }

  /** Ends the call the way a lost connection does, without an error to show. */
  private hangUp(): void {
    if (this.isStopped()) return;
    this.deps.logger.info({ agentId: this.agentIdValue }, "live_voice.hung_up");
    void this.shutdown().finally(() => {
      this.emitStatus("error");
      this.deps.onEnded?.();
    });
  }

  /**
   * Sends one task now, steering into the agent's running turn. Everything sent to an agent
   * before it replies shares one batch, and its reply is spoken when the agent goes idle.
   */
  private async sendTask(agentId: string, task: VoiceTask): Promise<RelayDelivery> {
    let batch = this.batch;
    if (!batch?.accepting || batch.agentId !== agentId) {
      batch = this.startBatch(agentId);
      if (agentId === this.agentIdValue) this.batch = batch;
      if (this.state === "ready") this.emitReadyOrAsking();
    }
    return batch.send(task);
  }

  private startBatch(agentId: string): AgentRelayBatch {
    this.lateTexts?.stop();
    const batch = new AgentRelayBatch(this.relayDeps(), {
      agentId,
      onNeedsPermission: (what) =>
        this.inject(
          this.isAway(agentId)
            ? `[Paseo] Say only: "${this.nameOf(agentId)} needs your approval."`
            : `[Agent needs approval] The agent is waiting for the user to approve ${what} in Paseo.\n\nTell the user in one short sentence.`,
        ),
      onUpdate: (text, tasks) => {
        if (this.isAway(agentId)) {
          if (text !== null) this.noteAnswerAway(agentId, "has answered");
          return;
        }
        const about = `[Agent update] About ${namesOf(tasks)}.`;
        this.inject(
          text === null ? `${about} ${STILL_WORKING}` : `${about}\n${text}\n\n${PASS_ON_UPDATE}`,
        );
      },
      onOwedChange: () => {
        if (this.state === "ready") this.emitReadyOrAsking();
      },
    });
    this.batches.add(batch);
    void batch.result.then((outcome) => this.onBatchSettled(batch, outcome));
    return batch;
  }

  /** The user has moved on to another agent, whose words these must not be taken for. */
  private isAway(agentId: string): boolean {
    return agentId !== this.agentIdValue;
  }

  /** A subagent or a background job can wake the agent again after its reply. */
  private listenForLateTexts(batch: AgentRelayBatch): void {
    this.lateTexts?.stop();
    this.lateTexts = new LateTexts(this.relayDeps(), {
      agentId: batch.agentId,
      afterSeq: batch.lastSeq,
      onText: (text) => this.inject(`[Agent update]\n${text}\n\n${PASS_ON_UPDATE}`),
    });
  }

  private relayDeps(): AgentRelayDeps {
    const { agentManager, dispatchPrompt, logger } = this.deps;
    return { agentManager, dispatchPrompt, logger };
  }

  /** The user hears that an agent they left has answered, and the answer when they come back. */
  private noteAnswerAway(agentId: string, what: "has answered" | "ran into an error"): void {
    if (this.answeredAway.has(agentId)) return;
    this.answeredAway.add(agentId);
    this.inject(`[Paseo] Say only: "${this.nameOf(agentId)} ${what}."`);
  }

  /** An agent on another host answered what the user asked it earlier in this call. */
  reportAnswer(from: { agentId: string; fromAgentId: string; name: string }): void {
    if (from.agentId !== this.agentIdValue) return;
    if (from.fromAgentId !== from.agentId) {
      this.inject(`[Paseo] Say only: "${from.name} has answered."`);
      return;
    }
    void this.tellLastAnswer(from.agentId);
  }

  private async tellLastAnswer(agentId: string): Promise<void> {
    try {
      const text = await this.deps.agentManager.getLastAssistantMessage(agentId);
      if (text) this.inject(`[Agent reply]\n${text}\n\n${SUMMARIZE_REPLY}`);
    } catch (error) {
      this.deps.logger.warn({ err: error, agentId }, "live_voice.reported_answer_failed");
    }
  }

  private onBatchSettled(batch: AgentRelayBatch, outcome: RelayOutcome): void {
    this.batches.delete(batch);
    if (this.batch === batch) this.batch = null;
    if (this.isStopped()) return;
    if (outcome.kind !== "cancelled" && !this.isAway(batch.agentId)) this.listenForLateTexts(batch);
    if (this.isAway(batch.agentId)) {
      if (outcome.kind === "error") this.noteAnswerAway(batch.agentId, "ran into an error");
      if (outcome.kind === "reply") this.noteAnswerAway(batch.agentId, "has answered");
    } else if (outcome.kind === "reply") {
      this.inject(
        `[Agent reply] To ${namesOf(outcome.tasks)}.\n${outcome.text}\n\n${SUMMARIZE_REPLY}`,
      );
    } else if (outcome.kind === "error") {
      this.inject(
        `[Agent reply] No reply to ${namesOf(outcome.tasks)}: ${outcome.message}\n\nTell the user in one short sentence.`,
      );
    }
    if (this.state === "ready") this.emitReadyOrAsking();
  }

  /**
   * Gives the voice model a message from the agent to speak. It waits for a pause, because one
   * sent while the model or the user talks cuts the sentence off. Relay mode is silent, so
   * nothing is injected there.
   */
  private inject(text: string): void {
    if (this.modeValue === "relay" || this.isStopped()) return;
    this.pendingInjections.push(text);
    this.flushInjections();
  }

  /** Something the user hears from Paseo itself, in relay mode too. */
  private tell(text: string): void {
    this.pendingInjections.push(`[Paseo] ${text}`);
    this.flushInjections();
  }

  private flushInjections(force = false): void {
    if (this.pendingInjections.length === 0 || this.state !== "ready") return;
    const talking = this.modelTurnOpen || this.heardSinceTurnEnd;
    if (this.activityOpen || (talking && !force)) {
      this.injectionTimer ??= setTimeout(() => {
        this.injectionTimer = undefined;
        this.flushInjections(true);
      }, INJECT_MAX_WAIT_MS);
      return;
    }
    clearTimeout(this.injectionTimer);
    this.injectionTimer = undefined;
    // One message: a second one would interrupt the model as it speaks the first.
    const text = this.pendingInjections.join("\n\n");
    if (this.connection?.say(text)) {
      this.pendingInjections = [];
      this.afterSend = null;
      this.noticeOpen = this.modeValue === "relay";
      // The model answers this text next, and nothing in it may switch.
      if (!this.heardSinceTurnEnd) this.userAsked = false;
    }
  }

  // ---- end of session -------------------------------------------------------------------

  private fatal(message: string): void {
    if (this.isStopped()) return;
    const agentId = this.agentIdValue!;
    this.deps.logger.error({ agentId, err: message }, "live_voice.fatal");
    void this.shutdown().finally(() => {
      this.emitStatus("error", message);
      this.deps.onEnded?.();
    });
  }

  /** Ends the conversation: saves the transcript, cancels waits, closes the connection. */
  async stop(): Promise<void> {
    if (this.isStopped() || this.state === "idle") {
      this.state = "closed";
      return;
    }
    await this.shutdown();
  }

  private async shutdown(): Promise<void> {
    const wasStarted = this.startedAt > 0;
    this.state = "closed";
    this.finishAudioGroup();
    for (const pending of this.batches) pending.cancel();
    this.batches.clear();
    this.batch = null;
    this.lateTexts?.stop();
    this.clearReleaseTimer();
    clearTimeout(this.injectionTimer);
    clearTimeout(this.hangUpTimer);
    this.pendingInjections = [];
    const connection = this.connection;
    this.connection = null;
    connection?.close();
    const grokSeconds = this.line?.grokSeconds() ?? 0;
    // The session is ending: whatever is held goes into the timeline now. Relay mode's unsent
    // words are dropped: only a finished turn goes to the agent.
    if (this.modeValue === "relay") {
      this.inputText = "";
      this.outputText = "";
    }
    await this.flushTranscripts(true);
    if (grokSeconds >= 1) await this.noteGrokTime(grokSeconds);
    for (const agentId of this.heldRows.keys()) await this.appendHeldRows(agentId, true);
    for (const stopWatch of this.idleWatches.values()) stopWatch();
    this.idleWatches.clear();
    if (wasStarted) {
      this.deps.logger.info(
        {
          agentId: this.agentIdValue,
          mode: this.modeValue,
          provider: this.line?.provider,
          grokSeconds: Math.round(grokSeconds),
          durationMs: Date.now() - this.startedAt,
          turns: this.turns,
          totalTokens: this.tokens,
        },
        "live_voice.stopped",
      );
    }
  }

  /** The chat says how long the call used Grok, to compare with the weekly Grok allowance. */
  private async noteGrokTime(seconds: number): Promise<void> {
    let week = "";
    try {
      const total = await this.deps.recordGrokCall(seconds);
      week = ` Grok voice on this host in the last 7 days: ${formatCallLength(total)}.`;
    } catch (error) {
      this.deps.logger.warn({ err: error }, "live_voice.usage_not_recorded");
    }
    this.addNotice("info", `Voice call with Grok: ${formatCallLength(seconds)}.${week}`);
  }
}
