import { randomUUID } from "node:crypto";
import type pino from "pino";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "../../../agent/agent-manager.js";
import { Pcm16MonoResampler } from "../../../agent/pcm16-resampler.js";
import { createVoiceMirrorItem } from "../../../agent/voice-mirror.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import type { ResolveSecret } from "../../../secrets/vault-secret.js";
import { parsePcmRateFromFormat } from "../../../speech/audio.js";
import { AskAgentRun, type AskAgentDeps } from "./ask-agent.js";
import {
  defaultLiveSocketFactory,
  GeminiLiveConnection,
  SETUP_TIMEOUT_MS,
  type LiveCloseInfo,
  type LiveSocketFactory,
} from "./connection.js";
import { MISSING_LIVE_VOICE_KEY_MESSAGE, type LiveVoiceConfig } from "./config.js";
import {
  buildSystemInstruction,
  readSystemTranscriptTail,
  readTranscriptPage,
  type AgentHeaderInfo,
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
  ALREADY_ASKING_OUTPUT,
  ASK_AGENT_TOOL,
  liveVoiceToolDeclarations,
  needsPermissionOutput,
  READ_TRANSCRIPT_TOOL,
} from "./tools.js";

export const MAX_RECONNECT_ATTEMPTS = 3;
export const RECONNECT_BACKOFF_MS = 500;
export const REPLY_MAX_CHARS = 6_000;
/** How long ask_agent waits for the voice model to finish the sentence it says around the call. */
export const MODEL_TURN_END_WAIT_MS = 4_000;
/** 10 ms of PCM16 mono at 24 kHz: the trailing chunk that tells older clients a group ended. */
const SILENCE_CHUNK_BASE64 = Buffer.alloc(480).toString("base64");
const FATAL_CLOSE_CODES = new Set([1007, 1008]);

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
  /** Loads the agent when it is not live. Never rewrites its system prompt or reloads its session. */
  loadAgent(agentId: string): Promise<ManagedAgent>;
  dispatchPrompt: AskAgentDeps["dispatchPrompt"];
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

interface PendingAsk {
  callId: string;
  epoch: number;
  question: string;
  run: AskAgentRun | null;
  answered: boolean;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/** One Gemini Live conversation about one agent, owned by one socket. */
export class LiveVoiceSession {
  private state: LiveState = "idle";
  private agentIdValue: string | null = null;
  private apiKey = "";
  private config: LiveVoiceConfig | null = null;
  private systemInstruction = "";
  private connection: GeminiLiveConnection | null = null;
  private epoch = 0;
  private resumptionHandle: string | null = null;
  private reconnecting: Promise<void> | null = null;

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
  /** Finished voice rows not in the timeline yet: they wait while the agent has a run in flight. */
  private heldRows: AgentTimelineItem[] = [];
  private stopIdleWatch: (() => void) | null = null;
  private appendChain: Promise<void> = Promise.resolve();

  // Tools
  private pendingAsk: PendingAsk | null = null;
  private readonly cancelledCallIds = new Set<string>();
  private pendingInjections: string[] = [];
  /** The voice model is mid-utterance: it has spoken since its last turn ended. */
  private modelTurnOpen = false;
  private readonly turnEndWaiters = new Set<() => void>();

  constructor(private readonly deps: LiveVoiceDeps) {}

  get agentId(): string | null {
    return this.agentIdValue;
  }

  /** The session is starting, running or reconnecting. */
  get isActive(): boolean {
    return this.state !== "idle" && this.state !== "closed";
  }

  async start(agentId: string): Promise<void> {
    if (this.state !== "idle") throw new Error("Live voice session already started");
    this.state = "starting";
    this.agentIdValue = agentId;
    try {
      const config = this.deps.getConfig();
      if (!config.apiKey) throw new Error(MISSING_LIVE_VOICE_KEY_MESSAGE);
      if (!config.enabled) throw new Error("Live voice is turned off on this host");
      this.config = config;
      this.apiKey = (await this.resolveKey(config.apiKey)) ?? "";
      if (!this.apiKey) throw new Error(MISSING_LIVE_VOICE_KEY_MESSAGE);
      const agent = await this.deps.loadAgent(agentId);
      const transcriptTail = await readSystemTranscriptTail(this.deps.agentManager, agentId);
      this.systemInstruction = buildSystemInstruction({
        header: agentHeader(agent),
        transcriptTail,
      });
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
        tools: liveVoiceToolDeclarations(),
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
    if (epoch !== this.epoch || this.isStopped()) return;
    if (event.usage?.totalTokenCount) this.tokens += event.usage.totalTokenCount;
    if (event.resumptionHandle?.resumable) this.resumptionHandle = event.resumptionHandle.newHandle;
    if (event.goAway && this.resumptionHandle) void this.reconnect("go_away");
    if (event.voiceActivity) this.onVoiceActivity(event.voiceActivity);
    for (const chunk of event.audioChunks) this.emitAudioChunk(chunk);
    if (event.inputTranscription) this.inputText += event.inputTranscription;
    if (event.outputTranscription) this.outputText += event.outputTranscription;
    if (event.audioChunks.length > 0 || event.outputTranscription) this.modelTurnOpen = true;
    if (event.interrupted) {
      this.finishAudioGroup();
      if (!this.activityOpen) {
        this.emitInputState(true);
        this.emitInputState(false);
      }
      this.endModelTurn();
    }
    if (event.turnComplete) {
      this.turns += 1;
      this.finishAudioGroup();
      this.endModelTurn();
    }
    for (const id of event.cancelledToolCallIds) this.cancelledCallIds.add(id);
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

  private endModelTurn(): void {
    this.modelTurnOpen = false;
    void this.flushTranscripts();
    for (const resume of this.turnEndWaiters) resume();
    this.turnEndWaiters.clear();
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
    if (epoch !== this.epoch || this.isStopped()) return;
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
    void this.flushTranscripts();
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
      payload: { agentId: this.agentIdValue!, state, message: message ?? null },
    });
  }

  private emitReadyOrAsking(): void {
    this.emitStatus(this.pendingAsk ? "asking_agent" : "ready");
  }

  // ---- transcripts ----------------------------------------------------------------------

  /**
   * Queues what was heard and said since the last flush, the user's words first, and appends it
   * once the agent has no run in flight: rows written into a running turn would split the agent's
   * streamed reply around them and sit inside its turn. `force` (session end) writes them now.
   */
  private flushTranscripts(force = false): Promise<void> {
    const user = this.inputText.trim();
    const model = this.outputText.trim();
    this.inputText = "";
    this.outputText = "";
    if (user) this.heldRows.push(createVoiceMirrorItem("user", user));
    if (model) this.heldRows.push(createVoiceMirrorItem("assistant", model));
    return this.appendHeldRows(force);
  }

  private appendHeldRows(force: boolean): Promise<void> {
    const agentId = this.agentIdValue;
    if (!agentId || this.heldRows.length === 0) return this.appendChain;
    if (!force && this.deps.agentManager.hasInFlightRun(agentId)) {
      this.appendWhenIdle(agentId);
      return this.appendChain;
    }
    this.stopIdleWatch?.();
    this.stopIdleWatch = null;
    const rows = this.heldRows.splice(0);
    this.appendChain = this.appendChain.then(() => this.appendItems(agentId, rows));
    return this.appendChain;
  }

  private appendWhenIdle(agentId: string): void {
    if (this.stopIdleWatch) return;
    this.stopIdleWatch = this.deps.agentManager.subscribe(
      (event) => {
        if (event.type !== "agent_state" || this.deps.agentManager.hasInFlightRun(agentId)) return;
        void this.appendHeldRows(false);
      },
      { agentId, replayState: false },
    );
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
    if (call.name === READ_TRANSCRIPT_TOOL) {
      const requested = call.args.page;
      const page =
        typeof requested === "number" && Number.isInteger(requested) && requested >= 0
          ? requested
          : 0;
      const result = await readTranscriptPage(this.deps.agentManager, this.agentIdValue!, page);
      this.respond(epoch, call, { ...result });
      return;
    }
    if (call.name === ASK_AGENT_TOOL) {
      await this.handleAskAgent(epoch, call);
      return;
    }
    this.respond(epoch, call, { error: `Unknown tool ${call.name}` });
  }

  private callIsLive(ask: PendingAsk): boolean {
    return (
      !ask.answered &&
      ask.epoch === this.epoch &&
      !this.cancelledCallIds.has(ask.callId) &&
      this.connection?.isOpen === true
    );
  }

  private async handleAskAgent(epoch: number, call: GeminiFunctionCall): Promise<void> {
    const question = typeof call.args.question === "string" ? call.args.question.trim() : "";
    if (!question) {
      this.respond(epoch, call, { error: "ask_agent needs a question" });
      return;
    }
    if (this.pendingAsk) {
      this.respond(epoch, call, { ...ALREADY_ASKING_OUTPUT }, "WHEN_IDLE");
      return;
    }
    const ask: PendingAsk = { callId: call.id, epoch, question, run: null, answered: false };
    this.pendingAsk = ask;
    await this.waitForModelTurnEnd(MODEL_TURN_END_WAIT_MS);
    await this.flushTranscripts();
    if (this.isStopped() || this.pendingAsk !== ask) return;
    this.emitStatus("asking_agent");
    ask.run = new AskAgentRun(
      {
        agentManager: this.deps.agentManager,
        dispatchPrompt: this.deps.dispatchPrompt,
        logger: this.deps.logger,
      },
      {
        agentId: this.agentIdValue!,
        question,
        onNeedsPermission: (what) => {
          if (!this.callIsLive(ask)) return;
          ask.answered = true;
          this.respond(epoch, call, needsPermissionOutput(what), "WHEN_IDLE");
        },
      },
    );
    const outcome = await ask.run.result;
    if (outcome.kind === "cancelled") return;
    if (this.pendingAsk === ask) this.pendingAsk = null;
    const live = this.callIsLive(ask);
    ask.answered = true;
    if (outcome.kind === "reply") {
      const reply = truncateReply(outcome.text);
      if (live) this.respond(epoch, call, { reply }, "WHEN_IDLE");
      else {
        this.inject(
          `[The agent answered your earlier question: "${question}"] ${reply}\n\nSummarize this for the user now in a few spoken sentences.`,
        );
      }
    } else if (live) {
      this.respond(epoch, call, { error: outcome.message }, "WHEN_IDLE");
    } else {
      this.inject(
        `[Your earlier question to the agent could not be answered: "${question}"] ${outcome.message}\n\nTell the user briefly.`,
      );
    }
    if (this.state === "ready") this.emitReadyOrAsking();
  }

  private inject(text: string): void {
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
    const ask = this.pendingAsk;
    this.pendingAsk = null;
    ask?.run?.cancel();
    this.pendingInjections = [];
    const connection = this.connection;
    this.connection = null;
    connection?.close();
    // The session is ending: whatever is held goes into the timeline now.
    await this.flushTranscripts(true);
    this.stopIdleWatch?.();
    this.stopIdleWatch = null;
    if (wasStarted) {
      this.deps.logger.info(
        {
          agentId: this.agentIdValue,
          durationMs: Date.now() - this.startedAt,
          turns: this.turns,
          totalTokens: this.tokens,
        },
        "live_voice.stopped",
      );
    }
  }
}
