import { randomUUID } from "node:crypto";
import type pino from "pino";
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
  type RelayDelivery,
  type RelayOutcome,
  type VoiceRelay,
} from "./agent-relay.js";
import {
  defaultLiveSocketFactory,
  GeminiLiveConnection,
  SETUP_TIMEOUT_MS,
  type LiveCloseInfo,
  type LiveSocketFactory,
} from "./connection.js";
import { MISSING_LIVE_VOICE_KEY_MESSAGE, type LiveVoiceConfig } from "./config.js";
import {
  buildRelayInstruction,
  buildSwitchNote,
  buildSystemInstruction,
  readScreen,
  readSystemTranscript,
  readTranscript,
  SWITCH_TRANSCRIPT_CHARS,
  type AgentHeaderInfo,
  type PageReader,
  type ScreenView,
} from "./context.js";
import {
  buildAudioInput,
  buildSetupMessage,
  buildTextInput,
  buildToolResponse,
  INPUT_SAMPLE_RATE,
  scrubSecrets,
  type GeminiFunctionCall,
  type GeminiServerEvent,
} from "./gemini-protocol.js";
import {
  ASK_AGENT_TOOL,
  DUPLICATE_RELAY_OUTPUT,
  liveVoiceToolDeclarations,
  READ_SCREEN_TOOL,
  READ_TRANSCRIPT_TOOL,
  relayDeliveryOutput,
  TELL_AGENT_TOOL,
} from "./tools.js";

export const MAX_RECONNECT_ATTEMPTS = 3;
export const RECONNECT_BACKOFF_MS = 500;
export const REPLY_MAX_CHARS = 6_000;
/** How long a relay waits for the voice model to finish the sentence it says around the call. */
export const MODEL_TURN_END_WAIT_MS = 4_000;
/** A repeat of the same ask_agent or tell_agent call within this window is not sent again. */
export const RELAY_DEDUPE_MS = 15_000;
/** After the user lets go of a relay hold, how long the words they were saying may take to arrive. */
export const RELAY_RELEASE_SETTLE_MS = 1_500;
/** 10 ms of PCM16 mono at 24 kHz: the trailing chunk that tells older clients a group ended. */
const SILENCE_CHUNK_BASE64 = Buffer.alloc(480).toString("base64");
const FATAL_CLOSE_CODES = new Set([1007, 1008]);
const SUMMARIZE_REPLY =
  "Summarize this for the user now in a few spoken sentences, leading with the answer.";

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
  emit(message: SessionOutboundMessage): void;
  /** The session ended on its own (a fatal error mid-session): voice mode is off for the socket. */
  onEnded?: () => void;
  socketFactory?: LiveSocketFactory;
  setupTimeoutMs?: number;
}

type LiveState = "idle" | "starting" | "ready" | "reconnecting" | "closed";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The question (ask_agent) or message (tell_agent) a relay tool call carries; null when empty. */
function relayOf(call: GeminiFunctionCall): VoiceRelay | null {
  const kind = call.name === TELL_AGENT_TOOL ? "tell" : "ask";
  const raw = kind === "tell" ? call.args.message : call.args.question;
  const text = typeof raw === "string" ? raw.trim() : "";
  return text ? { kind, text } : null;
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

function truncateReply(text: string): string {
  return text.length <= REPLY_MAX_CHARS ? text : `${text.slice(0, REPLY_MAX_CHARS)}…`;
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

/** One Gemini Live conversation with the user, about the agent they are on; owned by one socket. */
export class LiveVoiceSession {
  private state: LiveState = "idle";
  private agentIdValue: string | null = null;
  private modeValue: LiveVoiceMode = "assistant";
  private apiKey = "";
  private config: LiveVoiceConfig | null = null;
  private systemInstruction = "";
  private connection: GeminiLiveConnection | null = null;
  private epoch = 0;
  private resumptionHandle: string | null = null;
  private reconnecting: Promise<void> | null = null;
  /** The connection is being replaced for another mode: its close is expected. */
  private switching = false;

  private startedAt = 0;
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
  /** The user has spoken since the voice model's last finished turn. */
  private heardSinceTurnEnd = false;
  /** A model turn ended since the user's last words: the next ones start a new sentence. */
  private wordsAfterTurn = false;
  /** Finished voice rows not in an agent's timeline yet: they wait while it has a run in flight. */
  private readonly heldRows = new Map<string, AgentTimelineItem[]>();
  private readonly idleWatches = new Map<string, () => void>();
  private appendChain: Promise<void> = Promise.resolve();

  // Messages to the agent
  /** What the current agent was told since its last reply; null when no reply is pending. */
  private batch: AgentRelayBatch | null = null;
  /** Every batch still owed a reply, a previous agent's included. */
  private readonly batches = new Set<AgentRelayBatch>();
  private readonly agentTitles = new Map<string, string>();
  private lastToolRelay: { key: string; at: number } | null = null;
  private pendingInjections: string[] = [];
  /** The voice model is mid-utterance: it has spoken since its last turn ended. */
  private modelTurnOpen = false;
  private readonly turnEndWaiters = new Set<() => void>();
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

  async start(agentId: string, mode: LiveVoiceMode = "assistant"): Promise<void> {
    if (this.state !== "idle") throw new Error("Live voice session already started");
    this.state = "starting";
    this.agentIdValue = agentId;
    this.modeValue = mode;
    try {
      const config = this.deps.getConfig();
      if (!config.apiKey) throw new Error(MISSING_LIVE_VOICE_KEY_MESSAGE);
      if (!config.enabled) throw new Error("Live voice is turned off on this host");
      this.config = config;
      this.apiKey = (await this.resolveKey(config.apiKey)) ?? "";
      if (!this.apiKey) throw new Error(MISSING_LIVE_VOICE_KEY_MESSAGE);
      this.systemInstruction = await this.buildInstruction();
      this.throwIfStopped();
      const connection = await this.openConnection(null);
      if (this.isStopped()) {
        connection.close();
        throw new Error("Live voice was stopped while starting");
      }
      this.connection = connection;
      this.state = "ready";
      this.startedAt = Date.now();
      this.emitStatus("ready");
    } catch (error) {
      this.state = "closed";
      throw new Error(scrubSecrets(messageOf(error), this.apiKey), { cause: error });
    }
  }

  /**
   * Moves a running session to another mode on a fresh Gemini connection, since a mode is a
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
    for (const resume of this.turnEndWaiters) resume();
    this.turnEndWaiters.clear();
    this.endPendingSpeech();
    this.modeValue = mode;
    this.resumptionHandle = null;
    this.deps.logger.info({ agentId, mode }, "live_voice.mode_switch");
    try {
      this.systemInstruction = await this.buildInstruction();
      const connection = await this.openConnection(null);
      if (this.isStopped()) {
        connection.close();
        return;
      }
      this.connection = connection;
      this.state = "ready";
      this.emitReadyOrAsking();
      this.flushInjections();
    } catch (error) {
      const message = scrubSecrets(messageOf(error), this.apiKey);
      this.fatal(`Live voice could not switch modes: ${message}`);
      throw new Error(message, { cause: error });
    } finally {
      this.switching = false;
    }
  }

  private async buildInstruction(): Promise<string> {
    const agentId = this.agentIdValue!;
    const header = this.rememberAgent(agentId, await this.deps.loadAgent(agentId));
    if (this.modeValue === "relay") return buildRelayInstruction({ header });
    const transcript = await readSystemTranscript(
      this.deps.agentManager,
      this.deps.pages ?? null,
      agentId,
    );
    return buildSystemInstruction({ header, transcript });
  }

  private rememberAgent(agentId: string, agent: ManagedAgent): AgentHeaderInfo {
    const header = agentHeader(agent);
    this.agentTitles.set(agentId, header.title?.trim() || "(untitled)");
    return header;
  }

  /**
   * Moves the conversation to another agent on this host. The Gemini connection and everything
   * said so far stay, and from now on the tools work on the new agent. What was said about the
   * previous agent is saved into its chat, and a reply it still owes is still spoken.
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
    this.endPendingSpeech();
    this.agentIdValue = agentId;
    const header = this.rememberAgent(agentId, agent);
    this.view = null;
    this.batch = null;
    this.lastToolRelay = null;
    this.deps.logger.info(
      { from: previous, agentId, mode: this.modeValue },
      "live_voice.agent_switch",
    );
    this.emitReadyOrAsking();
    if (this.modeValue === "relay") return;
    const transcript = await readSystemTranscript(
      this.deps.agentManager,
      this.deps.pages ?? null,
      agentId,
      SWITCH_TRANSCRIPT_CHARS,
    );
    if (this.isStopped() || this.agentIdValue !== agentId) return;
    this.inject(buildSwitchNote({ header, transcript }));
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
    this.connection?.send({ realtimeInput: { audioStreamEnd: true } });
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

  private async resolveKey(value: string): Promise<string | undefined> {
    try {
      return await this.deps.resolveSecret(value);
    } catch (error) {
      throw new Error(`Could not read the Gemini API key: ${scrubSecrets(messageOf(error))}`, {
        cause: error,
      });
    }
  }

  private isStopped(): boolean {
    return this.state === "closed";
  }

  private throwIfStopped(): void {
    if (this.isStopped()) throw new Error("Live voice was stopped while starting");
  }

  private openConnection(handle: string | null): Promise<GeminiLiveConnection> {
    const config = this.config!;
    const epoch = this.epoch + 1;
    return GeminiLiveConnection.open({
      factory: this.deps.socketFactory ?? defaultLiveSocketFactory,
      apiKey: this.apiKey,
      timeoutMs: this.deps.setupTimeoutMs ?? SETUP_TIMEOUT_MS,
      setupMessage: buildSetupMessage({
        model: config.model,
        voice: config.voice,
        systemInstruction: this.systemInstruction,
        tools: this.modeValue === "relay" ? [] : liveVoiceToolDeclarations(),
        resumptionHandle: handle,
      }),
      onEvent: (event) => this.onEvent(epoch, event),
      onClose: (info) => this.onSocketClose(epoch, info),
    }).then((connection) => {
      this.epoch = epoch;
      return connection;
    });
  }

  // ---- inbound from the app -------------------------------------------------------------

  handleAudioChunk(audioBase64: string, format: string, isLast: boolean): void {
    const connection = this.connection;
    if (this.state !== "ready" || !connection) return;
    if (isLast) {
      connection.send({ realtimeInput: { audioStreamEnd: true } });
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
    if (data.length > 0) connection.send(buildAudioInput(data));
  }

  // ---- events from Gemini ---------------------------------------------------------------

  private onEvent(epoch: number, event: GeminiServerEvent): void {
    if (epoch !== this.epoch || this.isStopped() || this.switching) return;
    if (event.usage?.totalTokenCount) this.tokens += event.usage.totalTokenCount;
    if (event.resumptionHandle?.resumable) this.resumptionHandle = event.resumptionHandle.newHandle;
    if (event.goAway && this.resumptionHandle) void this.reconnect("go_away");
    if (event.voiceActivity) this.onVoiceActivity(event.voiceActivity);
    this.onContent(event);
    if (event.interrupted) {
      this.finishAudioGroup();
      if (!this.activityOpen) {
        this.emitInputState(true);
        this.emitInputState(false);
      }
      this.endModelTurn(false);
    }
    if (event.turnComplete) {
      this.turns += 1;
      this.finishAudioGroup();
      this.endModelTurn(true);
    }
    for (const call of event.toolCalls) {
      void this.handleToolCall(epoch, call).catch((error: unknown) => {
        this.deps.logger.warn({ err: error, tool: call.name }, "live_voice.tool_call.failed");
        this.respond(epoch, call, { error: scrubSecrets(messageOf(error), this.apiKey) });
      });
    }
  }

  private onVoiceActivity(kind: "start" | "end"): void {
    this.activityOpen = kind === "start";
    this.emitInputState(this.activityOpen);
  }

  /**
   * What the model said and heard in this event: audio to play and both transcriptions. Relay
   * mode is silent: the voice model answers the user's words only to end its turn ("Sent."), which
   * is when Paseo sends them on, and that answer is never played.
   */
  private onContent(event: GeminiServerEvent): void {
    if (event.audioChunks.length > 0 || event.outputTranscription) this.modelTurnOpen = true;
    if (this.modeValue === "assistant") {
      for (const chunk of event.audioChunks) this.emitAudioChunk(chunk);
    }
    if (event.inputTranscription) {
      this.inputText = joinWords(this.inputText, event.inputTranscription, this.wordsAfterTurn);
      this.wordsAfterTurn = false;
      this.heardSinceTurnEnd = true;
    }
    if (event.outputTranscription) this.outputText += event.outputTranscription;
  }

  /** `complete`: the voice model finished its turn rather than being interrupted. */
  private endModelTurn(complete: boolean): void {
    this.modelTurnOpen = false;
    this.wordsAfterTurn = true;
    if (complete) this.heardSinceTurnEnd = false;
    if (this.modeValue === "relay") this.endRelayTurn(complete);
    else void this.flushTranscripts();
    for (const resume of this.turnEndWaiters) resume();
    this.turnEndWaiters.clear();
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

  /** Relay mode: the user's words, as they said them, go to the agent; nothing comes back. */
  private sendRelayWords(): void {
    const text = this.inputText.trim();
    this.inputText = "";
    const agentId = this.agentIdValue;
    if (!text || !agentId) return;
    void this.deps
      .dispatchPrompt({ agentId, prompt: text, messageId: randomUUID() })
      .catch((error: unknown) => {
        this.deps.logger.warn({ err: error, agentId }, "live_voice.relay.dispatch_failed");
      });
  }

  /**
   * Resolves once the voice model finishes the utterance it is speaking (it says "I'll ask the
   * agent" around a tool call), so that utterance lands in the chat whole, before the question.
   */
  private waitForModelTurnEnd(maxMs: number): Promise<void> {
    if (!this.modelTurnOpen) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      this.turnEndWaiters.delete(done);
      resolve();
    }, maxMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    this.turnEndWaiters.add(done);
    return promise;
  }

  private onSocketClose(epoch: number, info: LiveCloseInfo): void {
    if (epoch !== this.epoch || this.isStopped() || this.switching) return;
    if (FATAL_CLOSE_CODES.has(info.code) || !this.resumptionHandle) {
      this.fatal(
        `Live voice connection closed (code ${info.code}${info.reason ? `: ${info.reason}` : ""})`,
      );
      return;
    }
    void this.reconnect("closed");
  }

  // ---- reconnect ------------------------------------------------------------------------

  private reconnect(reason: "go_away" | "closed"): Promise<void> {
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = this.runReconnect(reason).finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  private async runReconnect(reason: "go_away" | "closed"): Promise<void> {
    const agentId = this.agentIdValue!;
    this.state = "reconnecting";
    this.emitStatus("reconnecting");
    const previous = this.connection;
    this.connection = null;
    previous?.close();
    this.finishAudioGroup();
    this.activityOpen = false;
    // A resumed connection is the same conversation: relay mode keeps collecting the user's words.
    if (this.modeValue === "relay") this.outputText = "";
    else void this.flushTranscripts();
    this.deps.logger.info({ agentId, reason }, "live_voice.reconnecting");
    let lastError = "";
    for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, RECONNECT_BACKOFF_MS));
      if (this.isStopped()) return;
      try {
        const connection = await this.openConnection(this.resumptionHandle);
        if (this.isStopped()) {
          connection.close();
          return;
        }
        this.connection = connection;
        this.state = "ready";
        this.emitReadyOrAsking();
        this.flushInjections();
        return;
      } catch (error) {
        lastError = scrubSecrets(messageOf(error), this.apiKey);
        this.deps.logger.warn({ agentId, attempt, err: lastError }, "live_voice.reconnect_failed");
      }
    }
    this.fatal(`Live voice could not reconnect: ${lastError}`);
  }

  // ---- audio out ------------------------------------------------------------------------

  private emitAudioChunk(audio: string): void {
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
      },
    });
  }

  private emitReadyOrAsking(): void {
    this.emitStatus(this.batches.size > 0 ? "asking_agent" : "ready");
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
    if (user) rows.push(createVoiceMirrorItem("user", user));
    if (model) rows.push(createVoiceMirrorItem("assistant", model));
    if (rows.length > 0) this.heldRows.set(agentId, rows);
    return this.appendHeldRows(agentId, force);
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
        await this.deps.agentManager.appendTimelineItem(agentId, item);
      } catch (error) {
        this.deps.logger.warn({ err: error, agentId }, "live_voice.transcript_append_failed");
      }
    }
  }

  // ---- tools ----------------------------------------------------------------------------

  private respond(
    epoch: number,
    call: GeminiFunctionCall,
    output: Record<string, unknown>,
    scheduling?: "WHEN_IDLE",
  ): boolean {
    if (epoch !== this.epoch) return false;
    return (
      this.connection?.send(
        buildToolResponse({ id: call.id, name: call.name, output, scheduling }),
      ) ?? false
    );
  }

  private async handleToolCall(epoch: number, call: GeminiFunctionCall): Promise<void> {
    const agentId = this.agentIdValue!;
    const shownPages = this.deps.pages ?? null;
    if (call.name === READ_TRANSCRIPT_TOOL) {
      const read = await readTranscript(this.deps.agentManager, shownPages, agentId, {
        from: call.args.from === "start" ? "start" : "latest",
        pages: requestedPages(call.args),
      });
      const screen = await this.screenPages(agentId);
      this.respond(epoch, call, { ...read, agentStatus: this.agentStatus(agentId), screen });
      return;
    }
    if (call.name === READ_SCREEN_TOOL) {
      const screen = await readScreen(this.deps.agentManager, shownPages, agentId, this.view);
      this.respond(epoch, call, { ...screen, agentStatus: this.agentStatus(agentId) });
      return;
    }
    if (call.name === ASK_AGENT_TOOL || call.name === TELL_AGENT_TOOL) {
      await this.handleAgentRelay(epoch, call);
      return;
    }
    this.respond(epoch, call, { error: `Unknown tool ${call.name}` });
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

  /** Gemini sometimes repeats a call; a repeat within a few seconds is not sent twice. */
  private isRepeatedToolRelay(relay: VoiceRelay): boolean {
    const key = `${relay.kind}:${relay.text.replace(/\s+/g, " ").toLowerCase()}`;
    const now = Date.now();
    const repeated =
      this.lastToolRelay?.key === key && now - this.lastToolRelay.at < RELAY_DEDUPE_MS;
    this.lastToolRelay = { key, at: now };
    return repeated;
  }

  /** ask_agent / tell_agent: sent at once, answered at once with how it was delivered. */
  private async handleAgentRelay(epoch: number, call: GeminiFunctionCall): Promise<void> {
    const relay = relayOf(call);
    if (!relay) {
      const field = call.name === TELL_AGENT_TOOL ? "a message" : "a question";
      this.respond(epoch, call, { error: `${call.name} needs ${field}` });
      return;
    }
    if (this.isRepeatedToolRelay(relay)) {
      this.respond(epoch, call, { ...DUPLICATE_RELAY_OUTPUT }, "WHEN_IDLE");
      return;
    }
    await this.waitForModelTurnEnd(MODEL_TURN_END_WAIT_MS);
    await this.flushTranscripts();
    if (this.isStopped()) return;
    let delivery: RelayDelivery;
    try {
      delivery = await this.sendRelay(relay);
    } catch (error) {
      this.respond(
        epoch,
        call,
        { error: `Could not reach the agent: ${scrubSecrets(messageOf(error), this.apiKey)}` },
        "WHEN_IDLE",
      );
      return;
    }
    this.respond(epoch, call, relayDeliveryOutput(delivery), "WHEN_IDLE");
  }

  /**
   * Sends one relay now, steering into the agent's running turn. Everything sent to an agent
   * before it replies shares one batch, and its one reply is spoken when the agent goes idle.
   */
  private async sendRelay(relay: VoiceRelay): Promise<RelayDelivery> {
    let batch = this.batch;
    if (!batch?.accepting || batch.agentId !== this.agentIdValue) {
      batch = this.startBatch();
      this.batch = batch;
      if (this.state === "ready") this.emitStatus("asking_agent");
    }
    return batch.send(relay);
  }

  private startBatch(): AgentRelayBatch {
    const batch = new AgentRelayBatch(
      {
        agentManager: this.deps.agentManager,
        dispatchPrompt: this.deps.dispatchPrompt,
        logger: this.deps.logger,
      },
      {
        agentId: this.agentIdValue!,
        onNeedsPermission: (what) =>
          this.inject(
            `[Agent needs approval] ${this.fromAgent(batch)}The agent is waiting for the user to approve ${what} in Paseo.\n\nTell the user in one short sentence.`,
          ),
      },
    );
    this.batches.add(batch);
    void batch.result.then((outcome) => this.onBatchSettled(batch, outcome));
    return batch;
  }

  /** Names the agent a batch belongs to when the user has since moved to another one. */
  private fromAgent(batch: AgentRelayBatch): string {
    if (batch.agentId === this.agentIdValue) return "";
    const title = this.agentTitles.get(batch.agentId) ?? "(untitled)";
    return `(From ${title}, the agent the user was on before.) `;
  }

  private onBatchSettled(batch: AgentRelayBatch, outcome: RelayOutcome): void {
    this.batches.delete(batch);
    if (this.batch === batch) this.batch = null;
    if (this.isStopped()) return;
    if (outcome.kind === "reply") {
      this.inject(
        `[Agent reply] ${this.fromAgent(batch)}${truncateReply(outcome.text)}\n\n${SUMMARIZE_REPLY}`,
      );
    } else if (outcome.kind === "error") {
      this.inject(
        `[Agent reply] ${this.fromAgent(batch)}No reply: ${outcome.message}\n\nTell the user in one short sentence.`,
      );
    }
    if (this.state === "ready") this.emitReadyOrAsking();
  }

  /** Relay mode is silent, so nothing is injected there. */
  private inject(text: string): void {
    if (this.modeValue === "relay") return;
    if (this.state === "ready" && this.connection?.send(buildTextInput(text))) return;
    if (!this.isStopped()) this.pendingInjections.push(text);
  }

  private flushInjections(): void {
    const queued = this.pendingInjections;
    this.pendingInjections = [];
    for (const text of queued) this.inject(text);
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
    for (const resume of this.turnEndWaiters) resume();
    this.turnEndWaiters.clear();
    for (const pending of this.batches) pending.cancel();
    this.batches.clear();
    this.batch = null;
    this.clearReleaseTimer();
    this.pendingInjections = [];
    const connection = this.connection;
    this.connection = null;
    connection?.close();
    // The session is ending: whatever is held goes into the timeline now. Relay mode's unsent
    // words are dropped: only a finished turn goes to the agent.
    if (this.modeValue === "relay") {
      this.inputText = "";
      this.outputText = "";
    }
    await this.flushTranscripts(true);
    for (const agentId of this.heldRows.keys()) await this.appendHeldRows(agentId, true);
    for (const stopWatch of this.idleWatches.values()) stopWatch();
    this.idleWatches.clear();
    if (wasStarted) {
      this.deps.logger.info(
        {
          agentId: this.agentIdValue,
          mode: this.modeValue,
          durationMs: Date.now() - this.startedAt,
          turns: this.turns,
          totalTokens: this.tokens,
        },
        "live_voice.stopped",
      );
    }
  }
}
