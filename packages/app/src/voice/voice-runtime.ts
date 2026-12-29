import { Buffer } from "buffer";
import type {
  AgentStreamEventPayload,
  LiveVoiceMode,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { resolveVoiceUnavailableMessage } from "@/utils/server-info-capabilities";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { AudioEngine } from "@/audio";
import type { ThinkingCue } from "@/voice/thinking-cue";

const PCM_MIME_TYPE = "audio/pcm;rate=16000;bits=16";
const LIVE_STREAM_MIME_TYPE = "audio/pcm;rate=24000;bits=16";
const KEEP_AWAKE_TAG = "paseo:voice";
const THINKING_TONE_REPEAT_GAP_MS = 350;
/**
 * A reply is spoken as one TTS segment per sentence, and the daemon starts the next segment
 * only once the current one has finished playing, so a reply in progress is punctuated by short
 * silences. The cue is for a wait the user cannot otherwise explain, so it starts only once the
 * silence has outlasted those gaps.
 */
const THINKING_TONE_MIN_SILENCE_MS = 1500;
const DISPLAY_VOLUME_PUBLISH_INTERVAL_MS = 120;
const DISPLAY_VOLUME_CHANGE_EPSILON = 0.02;
const DISPLAY_VOLUME_ATTACK = 0.35;
const DISPLAY_VOLUME_RELEASE = 0.18;
/** In relay mode, a Space press shorter than this is a tap: the hold sticks until the next tap. */
export const RELAY_HOLD_TAP_MS = 300;
/** While the user scrolls, the chat view goes to the daemon at most this often. */
export const CHAT_VIEW_REPORT_INTERVAL_MS = 250;
/** Chat views remembered, the latest per agent, so a session that starts on one knows it. */
const CHAT_VIEW_MEMORY = 20;

type TurnEventType = Extract<
  AgentStreamEventPayload["type"],
  "turn_started" | "turn_completed" | "turn_failed" | "turn_canceled"
>;

export type VoiceRuntimePhase =
  | "disabled"
  | "starting"
  | "listening"
  | "submitting"
  | "waiting"
  | "playing"
  | "stopping";

export type VoiceSendBehavior = "interrupt" | "queue";
/** Live voice (Gemini Live or Grok) session state; null when the session is not a live one. */
export type VoiceLiveStatus = "ready" | "asking_agent" | "reconnecting";
export interface VoiceLiveStatusPayload {
  agentId: string;
  state: VoiceLiveStatus | "error";
  message?: string | null;
  mode?: LiveVoiceMode;
  provider?: string;
}
/**
 * Relay mode's hold on sending: "holding" while Space is held down, "sticky" after a tap until
 * the next tap. While held, the user's words collect instead of going to the agent at each pause.
 */
export type VoiceRelayHold = "off" | "holding" | "sticky";
/** What an agent's chat shows: the timeline row at the top of the viewport, and whether it is at the latest. */
export interface VoiceChatView {
  seq: number | null;
  atLatest: boolean;
}
export interface VoiceAgentRef {
  serverId: string;
  agentId: string;
}
/** Whether a call can move to an agent on this host. */
export type VoiceHostReadiness = "ready" | "offline" | "no_live_voice";
export interface StartVoiceOptions {
  sendBehavior?: VoiceSendBehavior;
  /** What the user wants from the new agent, said together with the switch. */
  task?: string;
}
export interface VoiceRuntimeSnapshot {
  phase: VoiceRuntimePhase;
  isVoiceMode: boolean;
  isVoiceSwitching: boolean;
  isMuted: boolean;
  sendBehavior: VoiceSendBehavior;
  /** The live voice mode this session runs in, and the one the next session starts in. */
  liveMode: LiveVoiceMode;
  relayHold: VoiceRelayHold;
  activeServerId: string | null;
  activeAgentId: string | null;
  /** The agent the user talked to by voice before this one: where "switch me back" goes. */
  previousAgent: VoiceAgentRef | null;
  liveStatus: VoiceLiveStatus | null;
  /** The voice model on the line, "gemini" or "grok"; null while the host has not said. */
  liveProvider: string | null;
  /** When the live call started, by this device's clock; null outside a live call. */
  liveStartedAt: number | null;
}

export interface VoiceRuntimeTelemetrySnapshot {
  volume: number;
  isSpeaking: boolean;
  segmentDuration: number;
}

export interface VoiceSessionAdapter {
  serverId: string;
  setVoiceMode(
    enabled: boolean,
    agentId?: string,
    options?: {
      sendBehavior?: VoiceSendBehavior;
      liveMode?: LiveVoiceMode;
      liveHandoff?: { task?: string; answered?: boolean };
    },
  ): Promise<void>;
  sendVoiceAudioChunk(audioData: string, mimeType: string): Promise<void>;
  audioPlayed(chunkId: string): Promise<void>;
  abortRequest(): Promise<void>;
  setAssistantAudioPlaying(isPlaying: boolean): void;
  /** What the user has on screen in the agent's chat, for its live session. Fire and forget. */
  reportLiveView(agentId: string, view: VoiceChatView): void;
  /** Relay mode: hold the user's words, or let go and send them. Fire and forget. */
  setLiveRelayHold(agentId: string, held: boolean): void;
  /** An agent on another host answered what the user asked before the call moved on. Fire and forget. */
  reportLiveAnswer(agentId: string, from: { agentId: string; name: string }): void;
}

export interface VoiceRuntimeDeps {
  engine: AudioEngine;
  getServerInfo(serverId: string): DaemonServerInfo | null;
  activateKeepAwake(tag: string): Promise<void>;
  deactivateKeepAwake(tag: string): Promise<void>;
  /** Tell the user a live voice session ended with an error. */
  reportLiveVoiceError(message: string): void;
  /** The user picked a live voice mode; the next session starts in it. */
  onLiveModeSelected?(mode: LiveVoiceMode): void;
  /** Calls back once with the agent's name when its running turn ends. Returns how to stop. */
  watchAnswer(agent: VoiceAgentRef, onAnswered: (name: string) => void): () => void;
  loadThinkingCue(): Promise<ThinkingCue>;
}

interface RuntimeSessionState {
  adapter: VoiceSessionAdapter;
  connected: boolean;
}

interface ContinuousVoiceUploader {
  reset(): void;
  pushPcmChunk(chunk: Uint8Array): void;
}

/** Agents remembered as talked to by voice. */
const RECENT_AGENTS = 20;

interface RuntimeState {
  snapshot: VoiceRuntimeSnapshot;
  telemetry: VoiceRuntimeTelemetrySnapshot;
  turnInProgress: boolean;
  serverSpeechDetected: boolean;
  transportReady: boolean;
  generation: number;
  segmentDurationTimer: ReturnType<typeof setInterval> | null;
  lastDisplayVolumePublishMs: number;
  serverSpeechStartedAt: number | null;
  /** True from the first streamed chunk until the streamed audio has drained or been cut. */
  streamPlaying: boolean;
  streamDrainTimer: ReturnType<typeof setTimeout> | null;
  /** The latest view of each agent's chat, oldest first; see CHAT_VIEW_MEMORY. */
  chatViews: Map<string, VoiceChatView>;
  chatViewTimer: ReturnType<typeof setTimeout> | null;
  relayKeyDown: boolean;
  relayKeyPressedAt: number;
  /** Agents the user talked to by voice, the latest first, earlier calls included. */
  recentAgents: VoiceAgentRef[];
  /** What the microphone hears while the call moves to another host: it is for the agent there. */
  heldCapture: Uint8Array[] | null;
  /** The voice model on the line the call is moving to; its host says so before the call is there. */
  arrivingProvider: string | null;
  /** Agents on hosts the call left that still owe an answer, and how to stop waiting for it. */
  owedAnswers: Map<string, () => void>;
  /** Agents that answered after the call left their host. */
  answeredAway: Set<string>;
}

type AudioOutputPayload = Extract<SessionOutboundMessage, { type: "audio_output" }>["payload"];

interface StreamingPlaybackChunk {
  id: string;
  chunkIndex: number;
  source: { arrayBuffer(): Promise<ArrayBuffer>; size: number; type: string };
}

interface StreamingPlaybackGroup {
  groupId: string;
  isVoiceMode: boolean;
  shouldPlay: boolean;
  chunks: Map<number, StreamingPlaybackChunk>;
  nextChunkToPlay: number;
  finalChunkIndex: number | null;
  started: boolean;
  ackedChunkIds: Set<string>;
}

interface RuntimePlaybackState {
  groups: Map<string, StreamingPlaybackGroup>;
  orderedGroupIds: string[];
  activeGroupId: string | null;
  processing: boolean;
  generation: number;
}

interface CueState {
  controller: AbortController | null;
  timeout: ReturnType<typeof setTimeout> | null;
}

const INITIAL_SNAPSHOT: VoiceRuntimeSnapshot = {
  phase: "disabled",
  isVoiceMode: false,
  isVoiceSwitching: false,
  isMuted: false,
  sendBehavior: "interrupt",
  liveMode: "assistant",
  relayHold: "off",
  activeServerId: null,
  activeAgentId: null,
  previousAgent: null,
  liveStatus: null,
  liveProvider: null,
  liveStartedAt: null,
};

const INITIAL_TELEMETRY: VoiceRuntimeTelemetrySnapshot = {
  volume: 0,
  isSpeaking: false,
  segmentDuration: 0,
};

let nextVoiceRuntimeInstanceId = 1;

export function isSameAgent(left: VoiceAgentRef | null, right: VoiceAgentRef | null): boolean {
  return left?.serverId === right?.serverId && left?.agentId === right?.agentId;
}

function snapshotsEqual(left: VoiceRuntimeSnapshot, right: VoiceRuntimeSnapshot): boolean {
  return (
    left.phase === right.phase &&
    left.isVoiceMode === right.isVoiceMode &&
    left.isVoiceSwitching === right.isVoiceSwitching &&
    left.isMuted === right.isMuted &&
    left.sendBehavior === right.sendBehavior &&
    left.liveMode === right.liveMode &&
    left.relayHold === right.relayHold &&
    left.activeServerId === right.activeServerId &&
    left.activeAgentId === right.activeAgentId &&
    isSameAgent(left.previousAgent, right.previousAgent) &&
    left.liveStatus === right.liveStatus &&
    left.liveProvider === right.liveProvider &&
    left.liveStartedAt === right.liveStartedAt
  );
}

function chatViewKey(serverId: string, agentId: string): string {
  return `${serverId}\u0000${agentId}`;
}

function telemetryEqual(
  left: VoiceRuntimeTelemetrySnapshot,
  right: VoiceRuntimeTelemetrySnapshot,
): boolean {
  return (
    left.volume === right.volume &&
    left.isSpeaking === right.isSpeaking &&
    left.segmentDuration === right.segmentDuration
  );
}

export interface VoiceRuntime {
  subscribe(listener: () => void): () => void;
  getSnapshot(): VoiceRuntimeSnapshot;
  subscribeTelemetry(listener: () => void): () => void;
  getTelemetrySnapshot(): VoiceRuntimeTelemetrySnapshot;
  registerSession(adapter: VoiceSessionAdapter): () => void;
  updateSessionConnection(serverId: string, connected: boolean): void;
  handleCapturePcm(chunk: Uint8Array): void;
  handleCaptureVolume(level: number): void;
  handleAudioOutput(serverId: string, payload: AudioOutputPayload): void;
  handleLiveStatus(serverId: string, payload: VoiceLiveStatusPayload): void;
  /**
   * Starts voice on this agent. A live call that is already running moves to the agent instead: on
   * the same host the voice session itself moves, on another host a new one takes the call over
   * without a gap. When that fails, the call stays where it is.
   */
  startVoice(serverId: string, agentId: string, options?: StartVoiceOptions): Promise<void>;
  hostReadiness(serverId: string): VoiceHostReadiness;
  /** Agents the user talked to by voice, the latest first. */
  getRecentAgents(): readonly VoiceAgentRef[];

  stopVoice(): Promise<void>;
  destroy(): Promise<void>;
  toggleMute(): void;
  setSendBehavior(sendBehavior: VoiceSendBehavior): Promise<void>;
  /** Picks the live voice mode: a running live session switches to it, the next one starts in it. */
  setLiveMode(liveMode: LiveVoiceMode): Promise<void>;
  /** What this agent's chat shows; its live session reads it when the user refers to the screen. */
  reportChatView(serverId: string, agentId: string, view: VoiceChatView): void;
  /** Relay mode's Space key went down. False when no relay session can hold, so the key does its usual job. */
  pressRelayHoldKey(): boolean;
  /** Relay mode's Space key came up: after a hold the words go out, after a tap the hold sticks. */
  releaseRelayHoldKey(): void;
  isVoiceModeForAgent(serverId: string, agentId: string): boolean;
  shouldPlayVoiceAudio(serverId: string): boolean;
  onAssistantAudioStarted(serverId: string): void;
  onAssistantAudioFinished(serverId: string): void;
  onTranscriptionResult(serverId: string, text: string): void;
  onServerSpeechStateChanged(serverId: string, isSpeaking: boolean): void;
  onTurnEvent(serverId: string, agentId: string, eventType: TurnEventType): void;
}

export function createVoiceRuntime(deps: VoiceRuntimeDeps): VoiceRuntime {
  const instanceId = nextVoiceRuntimeInstanceId++;
  const listeners = new Set<() => void>();
  const telemetryListeners = new Set<() => void>();
  const sessions = new Map<string, RuntimeSessionState>();
  const state: RuntimeState = {
    snapshot: INITIAL_SNAPSHOT,
    telemetry: INITIAL_TELEMETRY,
    turnInProgress: false,
    serverSpeechDetected: false,
    transportReady: false,
    generation: 0,
    segmentDurationTimer: null,
    lastDisplayVolumePublishMs: 0,
    serverSpeechStartedAt: null,
    streamPlaying: false,
    streamDrainTimer: null,
    chatViews: new Map(),
    chatViewTimer: null,
    relayKeyDown: false,
    relayKeyPressedAt: 0,
    recentAgents: [],
    heldCapture: null,
    arrivingProvider: null,
    owedAnswers: new Map(),
    answeredAway: new Set(),
  };
  const playback: RuntimePlaybackState = {
    groups: new Map(),
    orderedGroupIds: [],
    activeGroupId: null,
    processing: false,
    generation: 0,
  };
  const cue: CueState = {
    controller: null,
    timeout: null,
  };
  let cueLoad: Promise<ThinkingCue> | null = null;
  function loadCue(): Promise<ThinkingCue> {
    cueLoad ??= deps.loadThinkingCue().catch((error) => {
      cueLoad = null;
      throw error;
    });
    return cueLoad;
  }
  function emit(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function emitTelemetry(): void {
    for (const listener of telemetryListeners) {
      listener();
    }
  }

  function patchSnapshot(
    patch:
      | Partial<VoiceRuntimeSnapshot>
      | ((previous: VoiceRuntimeSnapshot) => VoiceRuntimeSnapshot),
  ): void {
    const next =
      typeof patch === "function" ? patch(state.snapshot) : { ...state.snapshot, ...patch };
    if (snapshotsEqual(next, state.snapshot)) {
      return;
    }
    state.snapshot = next;
    emit();
  }

  function patchTelemetry(
    patch:
      | Partial<VoiceRuntimeTelemetrySnapshot>
      | ((previous: VoiceRuntimeTelemetrySnapshot) => VoiceRuntimeTelemetrySnapshot),
  ): void {
    const next =
      typeof patch === "function" ? patch(state.telemetry) : { ...state.telemetry, ...patch };
    if (telemetryEqual(next, state.telemetry)) {
      return;
    }
    state.telemetry = next;
    emitTelemetry();
  }

  function getActiveSession(): RuntimeSessionState | null {
    if (!state.snapshot.activeServerId) {
      return null;
    }
    return sessions.get(state.snapshot.activeServerId) ?? null;
  }

  function liveFeature(
    feature: "liveVoiceView" | "liveVoiceRelayHold" | "liveVoiceHandoff",
  ): boolean {
    const serverId = state.snapshot.activeServerId;
    return serverId !== null && deps.getServerInfo(serverId)?.features?.[feature] === true;
  }

  function isLiveSessionOn(): boolean {
    return (
      state.snapshot.isVoiceMode &&
      state.snapshot.liveStatus !== null &&
      !state.snapshot.isVoiceSwitching
    );
  }

  function clearChatViewTimer(): void {
    if (state.chatViewTimer) {
      clearTimeout(state.chatViewTimer);
      state.chatViewTimer = null;
    }
  }

  /** Sends the active agent's latest chat view to its live session, on a host that reads it. */
  function sendChatView(): void {
    clearChatViewTimer();
    const { activeServerId, activeAgentId } = state.snapshot;
    if (!activeServerId || !activeAgentId || !isLiveSessionOn() || !liveFeature("liveVoiceView")) {
      return;
    }
    const view = state.chatViews.get(chatViewKey(activeServerId, activeAgentId));
    const session = sessions.get(activeServerId);
    if (view && session?.connected) {
      session.adapter.reportLiveView(activeAgentId, view);
    }
  }

  function setRelayHold(relayHold: VoiceRelayHold): void {
    const wasHeld = state.snapshot.relayHold !== "off";
    const held = relayHold !== "off";
    patchSnapshot((prev) => ({ ...prev, relayHold }));
    const agentId = state.snapshot.activeAgentId;
    const session = getActiveSession();
    if (held !== wasHeld && agentId && session?.connected) {
      session.adapter.setLiveRelayHold(agentId, held);
    }
  }

  /** Forgets a relay hold locally; the daemon drops its own when the mode or the agent changes. */
  function clearRelayHold(): void {
    state.relayKeyDown = false;
    patchSnapshot((prev) => ({ ...prev, relayHold: "off" }));
  }

  /** The call is running and can move to this agent. */
  function canMoveLiveCall(serverId: string, agentId: string): boolean {
    return (
      state.snapshot.isVoiceMode &&
      state.snapshot.liveStatus !== null &&
      state.snapshot.phase !== "stopping" &&
      !isSameAgent(activeAgent(), { serverId, agentId })
    );
  }

  function activeAgent(): VoiceAgentRef | null {
    const { activeServerId: serverId, activeAgentId: agentId } = state.snapshot;
    return serverId && agentId ? { serverId, agentId } : null;
  }

  /** The user talks to this agent now. "Back" is always the one before it. */
  function rememberAgent(agent: VoiceAgentRef): void {
    state.recentAgents = [
      agent,
      ...state.recentAgents.filter((recent) => !isSameAgent(recent, agent)),
    ].slice(0, RECENT_AGENTS);
    patchSnapshot({ previousAgent: state.recentAgents[1] ?? null });
  }

  /** The call left this agent for another host while it owes the user an answer. */
  function awaitAnswer(agent: VoiceAgentRef): void {
    const key = chatViewKey(agent.serverId, agent.agentId);
    state.owedAnswers.get(key)?.();
    const stop = deps.watchAnswer(agent, (name) => {
      state.owedAnswers.delete(key);
      const active = activeAgent();
      const session = getActiveSession();
      if (!active || !isLiveSessionOn()) return;
      if (!isSameAgent(active, agent)) state.answeredAway.add(key);
      if (session?.connected && liveFeature("liveVoiceHandoff")) {
        session.adapter.reportLiveAnswer(active.agentId, { agentId: agent.agentId, name });
      }
    });
    state.owedAnswers.set(key, stop);
  }

  function forgetAnswers(): void {
    for (const stop of state.owedAnswers.values()) stop();
    state.owedAnswers.clear();
    state.answeredAway.clear();
  }

  /** Moves run one at a time, in order, so the daemon ends on the agent picked last. */
  let liveMoves: Promise<void> = Promise.resolve();

  function moveLiveCall(
    session: RuntimeSessionState,
    agentId: string,
    options: StartVoiceOptions,
  ): Promise<void> {
    const target = { serverId: session.adapter.serverId, agentId };
    const run = async (): Promise<void> => {
      // Voice may have stopped, or moved on, while an earlier move was in flight.
      const from = activeAgent();
      if (!from || !canMoveLiveCall(target.serverId, agentId)) return;
      if (from.serverId === target.serverId) await runLiveMove(session, agentId);
      else await runHostMove(session, target, from, options);
      if (!isSameAgent(activeAgent(), target)) return;
      rememberAgent(target);
      sendChatView();
    };
    const move = liveMoves.then(run);
    liveMoves = move.catch(() => undefined);
    return move;
  }

  /**
   * Moves the call to an agent on another host. The session there starts before the one here ends,
   * and the microphone keeps running, so a host that cannot take the call leaves it as it was.
   */
  async function runHostMove(
    session: RuntimeSessionState,
    target: VoiceAgentRef,
    from: VoiceAgentRef,
    options: StartVoiceOptions,
  ): Promise<void> {
    const previousSession = getActiveSession();
    const generation = state.generation;
    const isStillOn = () => state.generation === generation && isSameAgent(activeAgent(), from);
    const wasOwed = state.snapshot.liveStatus === "asking_agent";
    const key = chatViewKey(target.serverId, target.agentId);
    const held: Uint8Array[] = [];
    clearRelayHold();
    state.heldCapture = held;
    state.arrivingProvider = null;
    patchSnapshot({ isVoiceSwitching: true });
    try {
      await session.adapter.setVoiceMode(true, target.agentId, {
        sendBehavior: state.snapshot.sendBehavior,
        liveMode: state.snapshot.liveMode,
        liveHandoff: {
          ...(options.task ? { task: options.task } : {}),
          ...(state.answeredAway.has(key) ? { answered: true } : {}),
        },
      });
      if (!isStillOn()) {
        // The call ended meanwhile, and with it the session it would have moved to.
        await session.adapter.setVoiceMode(false).catch(() => undefined);
        return;
      }
      state.answeredAway.delete(key);
      stopStreamedAudio();
      previousSession?.adapter.setAssistantAudioPlaying(false);
      state.serverSpeechDetected = false;
      patchSnapshot({
        activeServerId: target.serverId,
        activeAgentId: target.agentId,
        phase: "listening",
        liveStatus: "ready",
        liveProvider: state.arrivingProvider,
      });
      state.transportReady = true;
      if (previousSession?.connected) {
        void previousSession.adapter.setVoiceMode(false).catch((error: unknown) => {
          console.warn("[VoiceRuntime] The host the call left did not end its session:", error);
        });
      }
      if (wasOwed) awaitAnswer(from);
    } finally {
      state.heldCapture = null;
      // To the new agent, or on a failed move to the one the call is still on.
      for (const chunk of held) uploader.pushPcmChunk(chunk);
      patchSnapshot({ isVoiceSwitching: false });
    }
  }

  /**
   * Moves the live session on this host to another agent: the daemon keeps the conversation and
   * the microphone keeps running. The new agent is active before the request, so its statuses
   * are taken; a refused move goes back to the previous agent.
   */
  async function runLiveMove(session: RuntimeSessionState, agentId: string): Promise<void> {
    const previousAgentId = state.snapshot.activeAgentId;
    clearRelayHold();
    patchSnapshot((prev) => ({ ...prev, activeAgentId: agentId, isVoiceSwitching: true }));
    try {
      await session.adapter.setVoiceMode(true, agentId, {
        sendBehavior: state.snapshot.sendBehavior,
        liveMode: state.snapshot.liveMode,
      });
    } catch (error) {
      if (state.snapshot.activeAgentId === agentId) {
        patchSnapshot((prev) => ({ ...prev, activeAgentId: previousAgentId }));
      }
      throw error;
    } finally {
      patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: false }));
    }
  }

  function decodeAudioChunk(base64: string): Uint8Array {
    return Buffer.from(base64, "base64");
  }

  function toPlaybackSource(
    bytes: Uint8Array,
    format: string,
  ): { arrayBuffer(): Promise<ArrayBuffer>; size: number; type: string } {
    let mimeType: string;
    if (format === "pcm") mimeType = "audio/pcm;rate=24000;bits=16";
    else if (format === "mp3") mimeType = "audio/mpeg";
    else mimeType = `audio/${format}`;

    return {
      size: bytes.byteLength,
      type: mimeType,
      async arrayBuffer() {
        return Uint8Array.from(bytes).buffer;
      },
    };
  }

  function clearStreamDrainTimer(): void {
    if (state.streamDrainTimer) {
      clearTimeout(state.streamDrainTimer);
      state.streamDrainTimer = null;
    }
  }

  /** Cut streamed (live) audio now and forget that it was playing. */
  function stopStreamedAudio(): void {
    clearStreamDrainTimer();
    state.streamPlaying = false;
    deps.engine.stopStream();
  }

  function resetPlaybackState(): void {
    stopStreamedAudio();
    playback.generation += 1;
    playback.groups.clear();
    playback.orderedGroupIds = [];
    playback.activeGroupId = null;
    playback.processing = false;
  }

  function activateNextPlaybackGroup(): void {
    while (playback.orderedGroupIds.length > 0) {
      const groupId = playback.orderedGroupIds[0];
      if (playback.groups.has(groupId)) {
        playback.activeGroupId = groupId;
        return;
      }
      playback.orderedGroupIds.shift();
    }
    playback.activeGroupId = null;
  }

  function retireFinishedGroup(
    group: { groupId: string; started: boolean; isVoiceMode: boolean },
    serverId: string,
  ): void {
    playback.groups.delete(group.groupId);
    if (playback.orderedGroupIds[0] === group.groupId) {
      playback.orderedGroupIds.shift();
    } else {
      playback.orderedGroupIds = playback.orderedGroupIds.filter(
        (value) => value !== group.groupId,
      );
    }
    if (group.started && group.isVoiceMode) {
      api.onAssistantAudioFinished(serverId);
    }
  }

  function acknowledgeChunk(chunkId: string): void {
    const activeSession = getActiveSession();
    if (!activeSession) {
      return;
    }
    void activeSession.adapter.audioPlayed(chunkId).catch((error) => {
      console.warn("[VoiceRuntime] Failed to confirm audio playback:", error);
    });
  }

  async function processPlaybackQueue(serverId: string): Promise<void> {
    if (playback.processing) {
      return;
    }

    playback.processing = true;
    const generation = playback.generation;
    try {
      while (playback.activeGroupId) {
        if (generation !== playback.generation) {
          return;
        }

        const group = playback.groups.get(playback.activeGroupId);
        if (!group) {
          activateNextPlaybackGroup();
          continue;
        }

        const nextChunk = group.chunks.get(group.nextChunkToPlay);
        if (!nextChunk) {
          const groupIsFinished =
            group.finalChunkIndex !== null && group.nextChunkToPlay > group.finalChunkIndex;
          if (!groupIsFinished) {
            return;
          }
          retireFinishedGroup(group, serverId);
          activateNextPlaybackGroup();
          continue;
        }

        group.chunks.delete(group.nextChunkToPlay);

        if (group.shouldPlay && !group.started && group.isVoiceMode) {
          group.started = true;
          api.onAssistantAudioStarted(serverId);
        }

        try {
          if (group.shouldPlay) {
            await deps.engine.play(nextChunk.source);
          }
        } catch (error) {
          if (generation !== playback.generation) {
            return;
          }
          console.error(`[VoiceRuntime] play error chunk=${group.nextChunkToPlay}:`, error);
        }

        if (generation !== playback.generation) {
          return;
        }

        if (!group.ackedChunkIds.has(nextChunk.id)) {
          group.ackedChunkIds.add(nextChunk.id);
          acknowledgeChunk(nextChunk.id);
        }

        group.nextChunkToPlay += 1;
      }
    } finally {
      if (generation === playback.generation) {
        playback.processing = false;
      }
    }
  }

  function clearSegmentDurationTimer(): void {
    if (state.segmentDurationTimer) {
      clearInterval(state.segmentDurationTimer);
      state.segmentDurationTimer = null;
    }
  }

  function reconcileSegmentDurationTimer(): void {
    if (!state.serverSpeechDetected) {
      clearSegmentDurationTimer();
      patchTelemetry((prev) => ({ ...prev, segmentDuration: 0 }));
      return;
    }

    if (state.segmentDurationTimer) {
      return;
    }

    state.segmentDurationTimer = setInterval(() => {
      const startedAt = state.serverSpeechStartedAt;
      patchTelemetry((prev) => ({
        ...prev,
        segmentDuration: startedAt ? Date.now() - startedAt : 0,
      }));
    }, 100);
  }

  function canPlayCue(): boolean {
    return (
      state.snapshot.liveStatus === null &&
      state.snapshot.isVoiceMode &&
      state.snapshot.phase === "waiting" &&
      !state.telemetry.isSpeaking
    );
  }

  function stopCue(): void {
    cue.controller?.abort();
    cue.controller = null;
    if (cue.timeout) {
      clearTimeout(cue.timeout);
      cue.timeout = null;
    }
  }

  function resetCaptureTelemetry(): void {
    clearSegmentDurationTimer();
    state.serverSpeechStartedAt = null;
    patchTelemetry({ ...INITIAL_TELEMETRY });
  }

  function reconcileCue(): void {
    if (!canPlayCue()) {
      stopCue();
      return;
    }
    if (cue.controller) {
      return;
    }
    const controller = new AbortController();
    cue.controller = controller;

    const playNext = () => {
      if (controller.signal.aborted) {
        return;
      }
      let repeatDelayMs = THINKING_TONE_REPEAT_GAP_MS;
      void loadCue()
        .then((thinkingCue) => {
          repeatDelayMs += thinkingCue.durationMs;
          return deps.engine.play(thinkingCue.source, controller.signal);
        })
        .catch((error) => {
          if (controller.signal.aborted) {
            return;
          }
          console.warn(`[VoiceRuntime#${instanceId}] Cue playback failed:`, error);
        })
        .finally(() => {
          if (controller.signal.aborted) {
            return;
          }
          cue.timeout = setTimeout(playNext, repeatDelayMs);
        });
    };

    cue.timeout = setTimeout(playNext, THINKING_TONE_MIN_SILENCE_MS);
  }

  const uploader: ContinuousVoiceUploader = {
    reset() {},
    pushPcmChunk(chunk) {
      const activeSession = getActiveSession();
      if (
        !activeSession ||
        !state.transportReady ||
        !state.snapshot.isVoiceMode ||
        chunk.byteLength === 0
      ) {
        return;
      }

      const base64 = Buffer.from(chunk).toString("base64");

      void activeSession.adapter.sendVoiceAudioChunk(base64, PCM_MIME_TYPE).catch((error) => {
        console.error(`[VoiceRuntime#${instanceId}] Failed to send audio chunk:`, error);
      });
    },
  };

  function resetToDisabledState(): void {
    state.transportReady = false;
    state.turnInProgress = false;
    state.serverSpeechDetected = false;
    state.lastDisplayVolumePublishMs = 0;
    state.relayKeyDown = false;
    clearChatViewTimer();
    forgetAnswers();
    uploader.reset();
    resetCaptureTelemetry();
    // The mode is a preference that outlives the session.
    patchSnapshot({ ...INITIAL_SNAPSHOT, liveMode: state.snapshot.liveMode });
  }

  function publishDisplayVolume(level: number, nowMs: number): void {
    const previousVolume = state.telemetry.volume;
    const smoothing = level >= previousVolume ? DISPLAY_VOLUME_ATTACK : DISPLAY_VOLUME_RELEASE;
    const nextVolume = Math.max(
      0,
      Math.min(1, previousVolume + (level - previousVolume) * smoothing),
    );
    const enoughTimeElapsed =
      nowMs - state.lastDisplayVolumePublishMs >= DISPLAY_VOLUME_PUBLISH_INTERVAL_MS;
    const enoughChange = Math.abs(nextVolume - previousVolume) >= DISPLAY_VOLUME_CHANGE_EPSILON;

    if (!enoughTimeElapsed && !enoughChange) {
      return;
    }

    state.lastDisplayVolumePublishMs = nowMs;
    patchTelemetry((prev) => ({
      ...prev,
      volume: Number(nextVolume.toFixed(3)),
    }));
  }

  async function performLocalStop(): Promise<void> {
    stopCue();
    uploader.reset();
    resetPlaybackState();
    deps.engine.stop();
    deps.engine.clearQueue();
    await deps.engine.stopCapture().catch(() => undefined);
    await deps.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    getActiveSession()?.adapter.setAssistantAudioPlaying(false);
    resetToDisabledState();
  }

  async function resyncVoiceMode(serverId: string): Promise<void> {
    if (!acceptsVoiceEvents(serverId) || !state.snapshot.activeAgentId) {
      return;
    }

    const activeSession = getActiveSession();
    if (!activeSession || !activeSession.connected) {
      return;
    }

    const generation = state.generation;
    patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: true }));
    try {
      await activeSession.adapter.setVoiceMode(true, state.snapshot.activeAgentId, {
        sendBehavior: state.snapshot.sendBehavior,
        liveMode: state.snapshot.liveMode,
      });
      if (generation === state.generation) {
        state.transportReady = true;
      }
    } finally {
      if (generation === state.generation) {
        patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: false }));
      }
    }
    sendChatView();
  }

  function playStreamedChunk(serverId: string, payload: AudioOutputPayload): void {
    if (!api.shouldPlayVoiceAudio(serverId)) {
      return;
    }
    let drainMs: number;
    try {
      drainMs = deps.engine.streamPcm(decodeAudioChunk(payload.audio), LIVE_STREAM_MIME_TYPE);
    } catch (error) {
      console.error(`[VoiceRuntime#${instanceId}] Failed to stream audio:`, error);
      return;
    }
    if (!state.streamPlaying) {
      state.streamPlaying = true;
      api.onAssistantAudioStarted(serverId);
    }
    clearStreamDrainTimer();
    state.streamDrainTimer = setTimeout(
      () => {
        state.streamDrainTimer = null;
        state.streamPlaying = false;
        api.onAssistantAudioFinished(serverId);
      },
      Math.max(0, drainMs),
    );
  }

  function connectedSession(serverId: string): RuntimeSessionState {
    const session = sessions.get(serverId);
    if (!session) throw new Error(`Voice runtime is not ready for host ${serverId}`);
    if (!session.connected) throw new Error(`Host ${serverId} is not connected`);
    return session;
  }

  function acceptsVoiceEvents(serverId: string): boolean {
    return (
      state.snapshot.isVoiceMode &&
      state.snapshot.activeServerId === serverId &&
      state.snapshot.phase !== "stopping" &&
      state.snapshot.phase !== "disabled"
    );
  }

  const api: VoiceRuntime = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return state.snapshot;
    },

    subscribeTelemetry(listener) {
      telemetryListeners.add(listener);
      return () => {
        telemetryListeners.delete(listener);
      };
    },

    getTelemetrySnapshot() {
      return state.telemetry;
    },

    registerSession(adapter) {
      sessions.set(adapter.serverId, {
        adapter,
        connected: true,
      });

      return () => {
        const activeServerId = state.snapshot.activeServerId;
        sessions.delete(adapter.serverId);
        if (activeServerId === adapter.serverId) {
          void performLocalStop();
        }
      };
    },

    updateSessionConnection(serverId, connected) {
      const session = sessions.get(serverId);
      if (!session) {
        return;
      }
      session.connected = connected;
      if (state.snapshot.activeServerId !== serverId) {
        return;
      }
      if (!connected) {
        state.transportReady = false;
        return;
      }
      void resyncVoiceMode(serverId);
    },

    handleCapturePcm(chunk) {
      if (!state.snapshot.isVoiceMode || state.snapshot.isMuted) {
        return;
      }
      if (state.heldCapture) state.heldCapture.push(chunk.slice());
      else uploader.pushPcmChunk(chunk);
    },

    handleCaptureVolume(level) {
      if (state.snapshot.phase === "stopping") return;
      const nowMs = Date.now();
      const displayLevel = state.snapshot.isMuted ? 0 : level;
      publishDisplayVolume(displayLevel, nowMs);
      if (!state.snapshot.isVoiceMode || state.snapshot.isMuted) {
        patchTelemetry((prev) => ({
          ...prev,
          isSpeaking: false,
          segmentDuration: 0,
        }));
        return;
      }

      patchTelemetry((prev) => ({
        ...prev,
        isSpeaking: state.serverSpeechDetected,
      }));
      reconcileSegmentDurationTimer();
      reconcileCue();
    },

    handleAudioOutput(serverId, payload) {
      if (
        serverId !== state.snapshot.activeServerId ||
        !state.snapshot.isVoiceMode ||
        !payload.isVoiceMode
      ) {
        return;
      }

      if (state.snapshot.phase === "stopping") {
        acknowledgeChunk(payload.id);
        return;
      }

      if (payload.stream === true) {
        playStreamedChunk(serverId, payload);
        return;
      }

      const groupId = payload.groupId ?? payload.id;
      const chunkIndex = payload.chunkIndex ?? 0;
      const decoded = decodeAudioChunk(payload.audio);

      let group = playback.groups.get(groupId);
      if (!group) {
        group = {
          groupId,
          isVoiceMode: payload.isVoiceMode,
          shouldPlay: api.shouldPlayVoiceAudio(serverId),
          chunks: new Map(),
          nextChunkToPlay: 0,
          finalChunkIndex: null,
          started: false,
          ackedChunkIds: new Set(),
        };
        playback.groups.set(groupId, group);
        playback.orderedGroupIds.push(groupId);
        if (!playback.activeGroupId) {
          playback.activeGroupId = groupId;
        }
      }

      group.chunks.set(chunkIndex, {
        id: payload.id,
        chunkIndex,
        source: toPlaybackSource(decoded, payload.format),
      });
      if (payload.isLastChunk) {
        group.finalChunkIndex = chunkIndex;
      }

      void processPlaybackQueue(serverId);
    },

    handleLiveStatus(serverId, payload) {
      if (state.heldCapture && serverId !== state.snapshot.activeServerId && payload.provider) {
        state.arrivingProvider = payload.provider;
      }
      if (
        serverId !== state.snapshot.activeServerId ||
        payload.agentId !== state.snapshot.activeAgentId ||
        state.snapshot.phase === "disabled" ||
        state.snapshot.phase === "stopping"
      ) {
        return;
      }
      if (payload.state === "error") {
        // The daemon already ended the session; only the local side is left to tear down.
        state.generation += 1;
        const message = payload.message?.trim();
        void performLocalStop().finally(() => {
          if (message) {
            deps.reportLiveVoiceError(message);
          }
        });
        return;
      }
      patchSnapshot({
        liveStatus: payload.state,
        ...(payload.mode ? { liveMode: payload.mode } : {}),
        ...(payload.provider ? { liveProvider: payload.provider } : {}),
      });
    },

    async startVoice(serverId, agentId, options) {
      const session = connectedSession(serverId);

      const serverInfo = deps.getServerInfo(serverId);
      const live = serverInfo?.features?.liveVoice === true;
      if (live && canMoveLiveCall(serverId, agentId)) {
        await moveLiveCall(session, agentId, options ?? {});
        return;
      }
      // A live host runs voice on Gemini Live, not the speech-to-text/text-to-speech providers
      // the readiness check describes.
      const unavailableMessage = live
        ? null
        : resolveVoiceUnavailableMessage({
            serverInfo,
            mode: "voice",
          });
      if (unavailableMessage) {
        throw new Error(unavailableMessage);
      }
      const previousServerId = state.snapshot.activeServerId;
      const previousAgentId = state.snapshot.activeAgentId;
      const sendBehavior = options?.sendBehavior ?? state.snapshot.sendBehavior ?? "interrupt";
      const generation = state.generation + 1;
      let enabledCurrentVoiceMode = false;
      state.generation = generation;
      state.transportReady = false;
      patchSnapshot((prev) => ({
        ...prev,
        isVoiceSwitching: true,
        phase: "starting",
        sendBehavior,
        activeServerId: serverId,
        activeAgentId: agentId,
        liveStatus: live ? "ready" : null,
        liveProvider: null,
        liveStartedAt: null,
      }));

      try {
        if (
          state.snapshot.isVoiceMode &&
          previousServerId &&
          (previousServerId !== serverId || previousAgentId !== agentId)
        ) {
          const previousSession = sessions.get(previousServerId);
          if (previousSession) {
            previousSession.adapter.setAssistantAudioPlaying(false);
            await previousSession.adapter.setVoiceMode(false);
          }
        }

        await deps.activateKeepAwake(KEEP_AWAKE_TAG).catch((error) => {
          console.warn("[VoiceRuntime] Failed to activate keep-awake:", error);
        });

        await deps.engine.initialize();
        await session.adapter.setVoiceMode(true, agentId, {
          sendBehavior,
          liveMode: state.snapshot.liveMode,
        });
        enabledCurrentVoiceMode = true;
        await deps.engine.startCapture();
        if (state.generation !== generation) {
          return;
        }

        state.transportReady = true;
        state.turnInProgress = false;
        uploader.reset();
        resetCaptureTelemetry();
        patchSnapshot((prev) => ({
          ...prev,
          isVoiceMode: true,
          isVoiceSwitching: false,
          phase: "listening",
          liveStartedAt: live ? Date.now() : null,
          sendBehavior,
          isMuted: deps.engine.isMuted(),
        }));
        if (live) rememberAgent({ serverId, agentId });
        sendChatView();
      } catch (error) {
        if (enabledCurrentVoiceMode) {
          await session.adapter.setVoiceMode(false).catch(() => undefined);
        }
        await performLocalStop();
        throw error;
      }
    },

    hostReadiness(serverId) {
      if (!sessions.get(serverId)?.connected) return "offline";
      return deps.getServerInfo(serverId)?.features?.liveVoice === true ? "ready" : "no_live_voice";
    },

    getRecentAgents() {
      return state.recentAgents;
    },

    async stopVoice() {
      const activeSession = getActiveSession();
      const generation = state.generation + 1;
      state.generation = generation;
      patchSnapshot((prev) => ({
        ...prev,
        isVoiceSwitching: true,
        phase: "stopping",
      }));

      try {
        stopCue();
        state.serverSpeechDetected = false;
        resetCaptureTelemetry();
        uploader.reset();
        state.transportReady = false;
        resetPlaybackState();
        deps.engine.stop();
        deps.engine.clearQueue();
        activeSession?.adapter.setAssistantAudioPlaying(false);
        try {
          if (activeSession) {
            await activeSession.adapter.setVoiceMode(false);
          }
        } finally {
          // An unreachable daemon must not keep the microphone or the screen wake lock held.
          await deps.engine.stopCapture().catch(() => undefined);
          await deps.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
        }
      } finally {
        if (state.generation === generation) {
          resetToDisabledState();
        }
      }
    },

    async destroy() {
      await this.stopVoice().catch(() => undefined);
      await deps.engine.destroy();
      listeners.clear();
      telemetryListeners.clear();
      sessions.clear();
    },

    toggleMute() {
      const nextMuted = deps.engine.toggleMute();
      if (nextMuted) {
        uploader.reset();
        resetCaptureTelemetry();
        patchSnapshot((prev) => ({
          ...prev,
          isMuted: true,
        }));
        reconcileCue();
        return;
      }

      patchSnapshot((prev) => ({ ...prev, isMuted: false }));
    },

    reportChatView(serverId, agentId, view) {
      const key = chatViewKey(serverId, agentId);
      const previous = state.chatViews.get(key);
      if (previous?.seq === view.seq && previous.atLatest === view.atLatest) {
        return;
      }
      state.chatViews.delete(key);
      state.chatViews.set(key, view);
      if (state.chatViews.size > CHAT_VIEW_MEMORY) {
        const oldest = state.chatViews.keys().next().value;
        if (oldest !== undefined) state.chatViews.delete(oldest);
      }
      const isActive =
        serverId === state.snapshot.activeServerId && agentId === state.snapshot.activeAgentId;
      if (!isActive || state.chatViewTimer) {
        return;
      }
      state.chatViewTimer = setTimeout(sendChatView, CHAT_VIEW_REPORT_INTERVAL_MS);
    },

    pressRelayHoldKey() {
      const canHold =
        isLiveSessionOn() &&
        state.snapshot.liveMode === "relay" &&
        liveFeature("liveVoiceRelayHold");
      if (!canHold) {
        return false;
      }
      if (state.relayKeyDown) {
        return true;
      }
      state.relayKeyDown = true;
      if (state.snapshot.relayHold === "sticky") {
        // The second tap sends.
        setRelayHold("off");
        return true;
      }
      state.relayKeyPressedAt = Date.now();
      setRelayHold("holding");
      return true;
    },

    releaseRelayHoldKey() {
      if (!state.relayKeyDown) {
        return;
      }
      state.relayKeyDown = false;
      if (state.snapshot.relayHold !== "holding") {
        return;
      }
      const isTap = Date.now() - state.relayKeyPressedAt < RELAY_HOLD_TAP_MS;
      setRelayHold(isTap ? "sticky" : "off");
    },

    async setSendBehavior(sendBehavior) {
      if (state.snapshot.sendBehavior === sendBehavior) {
        return;
      }
      patchSnapshot((prev) => ({ ...prev, sendBehavior }));
      if (!state.snapshot.isVoiceMode) {
        return;
      }
      const activeSession = getActiveSession();
      if (!activeSession || !state.snapshot.activeAgentId) {
        return;
      }
      await activeSession.adapter.setVoiceMode(true, state.snapshot.activeAgentId, {
        sendBehavior,
        liveMode: state.snapshot.liveMode,
      });
    },

    async setLiveMode(liveMode) {
      const previous = state.snapshot.liveMode;
      if (previous === liveMode) {
        return;
      }
      patchSnapshot((prev) => ({ ...prev, liveMode }));
      clearRelayHold();
      deps.onLiveModeSelected?.(liveMode);
      const activeSession = getActiveSession();
      const agentId = state.snapshot.activeAgentId;
      if (!state.snapshot.isVoiceMode || state.snapshot.liveStatus === null) {
        return;
      }
      if (!activeSession || !agentId) {
        return;
      }
      patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: true }));
      try {
        await activeSession.adapter.setVoiceMode(true, agentId, {
          sendBehavior: state.snapshot.sendBehavior,
          liveMode,
        });
      } catch (error) {
        patchSnapshot((prev) => ({ ...prev, liveMode: previous }));
        deps.onLiveModeSelected?.(previous);
        throw error;
      } finally {
        patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: false }));
      }
    },

    isVoiceModeForAgent(serverId, agentId) {
      return (
        state.snapshot.isVoiceMode &&
        state.snapshot.activeServerId === serverId &&
        state.snapshot.activeAgentId === agentId
      );
    },

    shouldPlayVoiceAudio: acceptsVoiceEvents,

    onAssistantAudioStarted(serverId) {
      if (!acceptsVoiceEvents(serverId)) {
        return;
      }
      stopCue();
      getActiveSession()?.adapter.setAssistantAudioPlaying(true);
      patchSnapshot((prev) => ({ ...prev, phase: "playing" }));
    },

    onAssistantAudioFinished(serverId) {
      if (state.snapshot.activeServerId !== serverId) {
        return;
      }

      getActiveSession()?.adapter.setAssistantAudioPlaying(false);
      if (!acceptsVoiceEvents(serverId)) {
        return;
      }

      if (state.turnInProgress) {
        patchSnapshot((prev) => ({ ...prev, phase: "waiting" }));
        reconcileCue();
        return;
      }

      patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
      reconcileCue();
    },

    onTranscriptionResult(serverId, text) {
      if (!acceptsVoiceEvents(serverId)) {
        return;
      }

      if (text.trim()) {
        state.turnInProgress = true;
        patchSnapshot((prev) => ({ ...prev, phase: "waiting" }));
        reconcileCue();
        return;
      }

      state.turnInProgress = false;
      patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
      stopCue();
    },

    onServerSpeechStateChanged(serverId, isSpeaking) {
      if (!acceptsVoiceEvents(serverId)) {
        return;
      }

      state.serverSpeechDetected = isSpeaking;
      state.serverSpeechStartedAt = isSpeaking ? (state.serverSpeechStartedAt ?? Date.now()) : null;
      if (isSpeaking && state.snapshot.liveStatus !== null) {
        // Barge-in on the voice model: silence it at once and go back to listening.
        const wasPlaying = state.snapshot.phase === "playing";
        resetPlaybackState();
        getActiveSession()?.adapter.setAssistantAudioPlaying(false);
        if (wasPlaying) {
          patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
        }
      } else if (isSpeaking && state.snapshot.sendBehavior !== "queue") {
        const shouldInterruptPlayback =
          state.snapshot.phase === "playing" || playback.groups.size > 0;
        resetPlaybackState();
        stopCue();
        if (shouldInterruptPlayback) {
          deps.engine.stop();
          deps.engine.clearQueue();
        }
        getActiveSession()?.adapter.setAssistantAudioPlaying(false);
      }
      patchTelemetry((prev) => ({
        ...prev,
        isSpeaking,
      }));
      reconcileSegmentDurationTimer();
      reconcileCue();
    },

    onTurnEvent(serverId, agentId, eventType) {
      // A live session's phase follows the voice model; the agent's turns do not drive it.
      if (
        state.snapshot.liveStatus !== null ||
        !acceptsVoiceEvents(serverId) ||
        state.snapshot.activeAgentId !== agentId
      ) {
        return;
      }

      if (eventType === "turn_started") {
        state.turnInProgress = true;
        if (state.snapshot.phase !== "playing") {
          patchSnapshot((prev) => ({ ...prev, phase: "waiting" }));
          reconcileCue();
        }
        return;
      }

      state.turnInProgress = false;
      if (state.snapshot.phase !== "playing") {
        patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
      }
      stopCue();
    },
  };

  return api;
}
