import { Buffer } from "buffer";
import type {
  AgentStreamEventPayload,
  LiveVoiceMode,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { resolveVoiceUnavailableMessage } from "@/utils/server-info-capabilities";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { AudioEngine } from "@/audio";
import { type CallTrace, type CallTraceEvent, createCallTrace } from "@/voice/call-trace";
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
  recording?: boolean;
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
export interface StartVoiceOptions {
  sendBehavior?: VoiceSendBehavior;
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
  /** The host that runs the call: the one it started on, also while the agent is on another. */
  callServerId: string | null;
  /** The agent the user is talking to, and its host. */
  activeServerId: string | null;
  activeAgentId: string | null;
  /** The agent the user talked to by voice before this one: where "switch me back" goes. */
  previousAgent: VoiceAgentRef | null;
  liveStatus: VoiceLiveStatus | null;
  /** The voice model on the line, "gemini" or "grok"; null while the host has not said. */
  liveProvider: string | null;
  /** When the live call started, by this device's clock; null outside a live call. */
  liveStartedAt: number | null;
  /** The live call is recorded on its host; null when it cannot be. */
  isRecording: boolean | null;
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
      /** The agent's host when it is not this session's. */
      agentServerId?: string;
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
  /** Records the rest of the live call, or stops it. Fire and forget. */
  setLiveRecording(agentId: string, isOn: boolean): void;
  /** What this device played and heard, for the recording of the call. Fire and forget. */
  reportLiveClient(agentId: string, events: CallTraceEvent[]): void;
  /** Round-trip to the host, in ms. */
  measureRoundTrip(): Promise<number>;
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
  /** The host of a live call went away and the call ended with it, while the user was with `agent`. */
  reportLiveCallLost(agent: VoiceAgentRef): void;
  loadThinkingCue(): Promise<ThinkingCue>;
  /** This device, for the recording of a call. */
  describeDevice?(): Record<string, string | undefined>;
}

interface RuntimeSessionState {
  adapter: VoiceSessionAdapter;
  connected: boolean;
}

interface ContinuousVoiceUploader {
  reset(): void;
  pushPcmChunk(chunk: Uint8Array): void;
}

/** A live call ends when its host has been away this long. */
export const LOST_HOST_MS = 15_000;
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
  /** Runs while the host of the live call is not connected. */
  lostHostTimer: ReturnType<typeof setTimeout> | undefined;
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
  callServerId: null,
  activeServerId: null,
  activeAgentId: null,
  previousAgent: null,
  liveStatus: null,
  liveProvider: null,
  liveStartedAt: null,
  isRecording: null,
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
    left.callServerId === right.callServerId &&
    left.activeServerId === right.activeServerId &&
    left.activeAgentId === right.activeAgentId &&
    isSameAgent(left.previousAgent, right.previousAgent) &&
    left.liveStatus === right.liveStatus &&
    left.liveProvider === right.liveProvider &&
    left.liveStartedAt === right.liveStartedAt &&
    left.isRecording === right.isRecording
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
   * Starts voice on this agent. A live call that is already running switches to the agent instead,
   * on whatever host the agent is: the call stays on its own host and keeps its conversation. When
   * that fails, the call stays with the agent it had.
   */
  startVoice(serverId: string, agentId: string, options?: StartVoiceOptions): Promise<void>;
  /** The app has a connection to this host. */
  isHostConnected(serverId: string): boolean;
  /** Agents the user talked to by voice, the latest first. */
  getRecentAgents(): readonly VoiceAgentRef[];

  stopVoice(): Promise<void>;
  closeIdleMicrophone(): void;
  destroy(): Promise<void>;
  toggleMute(): void;
  setSendBehavior(sendBehavior: VoiceSendBehavior): Promise<void>;
  /** Picks the live voice mode: a running live session switches to it, the next one starts in it. */
  setLiveMode(liveMode: LiveVoiceMode): Promise<void>;
  /** Records the rest of the live call, or stops that. */
  setRecording(isOn: boolean): void;
  /** Something about this device that the recording of a call should know, like the app going hidden. */
  noteForRecording(kind: string, detail?: Record<string, unknown>): void;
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
    lostHostTimer: undefined,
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
    const { callServerId } = state.snapshot;
    return callServerId ? (sessions.get(callServerId) ?? null) : null;
  }

  function liveFeature(
    feature: "liveVoiceView" | "liveVoiceRelayHold" | "liveVoiceFleet" | "liveVoiceRecording",
  ): boolean {
    const serverId = state.snapshot.callServerId;
    return serverId !== null && deps.getServerInfo(serverId)?.features?.[feature] === true;
  }

  function isLiveSessionOn(): boolean {
    return (
      state.snapshot.isVoiceMode &&
      state.snapshot.liveStatus !== null &&
      !state.snapshot.isVoiceSwitching
    );
  }

  let trace: CallTrace | null = null;

  /** The host keeps what this device saw of the call with its recording. */
  function startTrace(): void {
    stopTrace();
    const session = getActiveSession();
    if (!session || !liveFeature("liveVoiceRecording")) return;
    trace = createCallTrace({
      send: (events) => {
        const agentId = state.snapshot.activeAgentId;
        if (agentId && session.connected) session.adapter.reportLiveClient(agentId, events);
      },
      readDevice: () => ({
        ...deps.describeDevice?.(),
        ...deps.engine.describe?.(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
      measureRoundTrip: () => session.adapter.measureRoundTrip(),
    });
  }

  function stopTrace(): void {
    trace?.close();
    trace = null;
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
    const session = getActiveSession();
    if (view && session?.connected) {
      session.adapter.reportLiveView(activeAgentId, view);
    }
  }

  function setRelayHold(relayHold: VoiceRelayHold): void {
    const wasHeld = state.snapshot.relayHold !== "off";
    const held = relayHold !== "off";
    patchSnapshot((prev) => ({ ...prev, relayHold }));
    if (held !== wasHeld) trace?.event(held ? "held" : "let_go");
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

  /** The call is running and can switch to this agent. */
  function canMoveLiveCall(serverId: string, agentId: string): boolean {
    return (
      state.snapshot.isVoiceMode &&
      state.snapshot.liveStatus !== null &&
      state.snapshot.phase !== "stopping" &&
      getActiveSession()?.connected === true &&
      (serverId === state.snapshot.callServerId || liveFeature("liveVoiceFleet")) &&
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

  /** Moves run one at a time, in order, so the daemon ends on the agent picked last. */
  let liveMoves: Promise<void> = Promise.resolve();

  function moveLiveCall(target: VoiceAgentRef): Promise<void> {
    const generation = state.generation;
    const run = async (): Promise<void> => {
      // Voice may have stopped, or moved on, while an earlier move was in flight.
      if (generation !== state.generation || !canMoveLiveCall(target.serverId, target.agentId))
        return;
      await runLiveMove(target);
      if (generation !== state.generation || !isSameAgent(activeAgent(), target)) return;
      rememberAgent(target);
      sendChatView();
    };
    const move = liveMoves.then(run);
    liveMoves = move.catch(() => undefined);
    return move;
  }

  /** Tells the host of the call who it is with now, and how it should run. */
  function setLiveAgent(
    session: RuntimeSessionState,
    { serverId, agentId }: VoiceAgentRef,
  ): Promise<void> {
    return session.adapter.setVoiceMode(true, agentId, {
      sendBehavior: state.snapshot.sendBehavior,
      liveMode: state.snapshot.liveMode,
      ...(serverId === session.adapter.serverId ? {} : { agentServerId: serverId }),
    });
  }

  /**
   * Switches the running call to another agent: its host keeps the conversation and the microphone
   * keeps running. The new agent is active before the request, so its statuses are taken; a refused
   * switch goes back to the previous agent.
   */
  async function runLiveMove(target: VoiceAgentRef): Promise<void> {
    const generation = state.generation;
    const { activeServerId, activeAgentId } = state.snapshot;
    clearRelayHold();
    patchSnapshot({
      activeServerId: target.serverId,
      activeAgentId: target.agentId,
      isVoiceSwitching: true,
    });
    try {
      await setLiveAgent(getActiveSession()!, target);
    } catch (error) {
      if (generation === state.generation) patchSnapshot({ activeServerId, activeAgentId });
      throw error;
    } finally {
      if (generation === state.generation) patchSnapshot({ isVoiceSwitching: false });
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
  function stopStreamedAudio(reason: string): void {
    trace?.cut(reason);
    clearStreamDrainTimer();
    state.streamPlaying = false;
    deps.engine.stopStream();
  }

  function resetPlaybackState(reason: string): void {
    stopStreamedAudio(reason);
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
    clearTimeout(state.lostHostTimer);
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

  let destroyed = false;
  let connectionRevision = 0;

  function closeIdleMicrophone(): void {
    if (state.snapshot.phase !== "disabled" || !deps.engine.describe?.().capturing) return;
    console.warn("[VoiceRuntime] Closing microphone without an active voice session");
    void deps.engine.stopCapture({ discard: true }).catch((error) => {
      console.error("[VoiceRuntime] Failed to close idle microphone", error);
    });
  }

  // Invalidate pending starts and cut local I/O synchronously. Neither the host nor a
  // previous call's delayed close owns the microphone of the next call.
  async function performLocalStop(): Promise<void> {
    const generation = ++state.generation;
    state.transportReady = false;
    patchSnapshot({ phase: "stopping", isVoiceSwitching: true });
    stopCue();
    state.serverSpeechDetected = false;
    resetCaptureTelemetry();
    uploader.reset();
    resetPlaybackState("call_ended");
    deps.engine.stop();
    deps.engine.clearQueue();
    const closing = deps.engine.stopCapture({ discard: true }).catch((error) => {
      console.error("[VoiceRuntime] Failed to stop capture", error);
    });
    stopTrace();
    getActiveSession()?.adapter.setAssistantAudioPlaying(false);
    await Promise.all([closing, deps.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined)]);
    if (generation === state.generation) {
      resetToDisabledState();
      closeIdleMicrophone();
    }
  }

  /** The call ends with its host. While no host is there it is this device that is offline: wait. */
  function endCallWithoutHost(): void {
    clearTimeout(state.lostHostTimer);
    state.lostHostTimer = setTimeout(() => {
      const agent = activeAgent();
      if (!agent || state.snapshot.liveStatus === null || getActiveSession()?.connected) return;
      if (![...sessions.values()].some(({ connected }) => connected)) {
        endCallWithoutHost();
        return;
      }
      void performLocalStop().finally(() => deps.reportLiveCallLost(agent));
    }, LOST_HOST_MS);
  }

  async function resyncVoiceMode(serverId: string): Promise<void> {
    const agent = activeAgent();
    if (!acceptsVoiceEvents(serverId) || !agent) {
      return;
    }

    const activeSession = getActiveSession();
    if (!activeSession || !activeSession.connected) {
      return;
    }

    const generation = state.generation;
    const revision = connectionRevision;
    patchSnapshot({ isVoiceSwitching: true });
    try {
      await setLiveAgent(activeSession, agent);
    } catch (error) {
      if (generation === state.generation && revision === connectionRevision) {
        await performLocalStop();
        deps.reportLiveVoiceError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (generation !== state.generation || revision !== connectionRevision) return;
    state.transportReady = true;
    patchSnapshot({ isVoiceSwitching: false });
    sendChatView();
  }

  function playStreamedChunk(serverId: string, payload: AudioOutputPayload): void {
    if (!api.shouldPlayVoiceAudio(serverId)) {
      return;
    }
    let drainMs: number;
    try {
      const pcm = decodeAudioChunk(payload.audio);
      drainMs = deps.engine.streamPcm(pcm, LIVE_STREAM_MIME_TYPE);
      if (!payload.isLastChunk) trace?.played(payload.groupId ?? "", pcm.byteLength, drainMs);
    } catch (error) {
      console.error(`[VoiceRuntime#${instanceId}] Failed to stream audio:`, error);
      trace?.event("play_failed", { error: String(error) });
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

  function voiceHost(serverId: string) {
    const session = sessions.get(serverId);
    if (!session) throw new Error(`Voice runtime is not ready for host ${serverId}`);
    if (!session.connected) throw new Error(`Host ${serverId} is not connected`);
    const serverInfo = deps.getServerInfo(serverId);
    const live = serverInfo?.features?.liveVoice === true;
    // A live host doesn't use the speech-to-text/text-to-speech providers in the readiness check.
    if (!live) {
      const message = resolveVoiceUnavailableMessage({ serverInfo, mode: "voice" });
      if (message) throw new Error(message);
    }
    return { session, live };
  }

  function acceptsVoiceEvents(serverId: string): boolean {
    return (
      state.snapshot.isVoiceMode &&
      state.snapshot.callServerId === serverId &&
      state.snapshot.phase !== "stopping" &&
      state.snapshot.phase !== "disabled"
    );
  }

  const api: VoiceRuntime = {
    closeIdleMicrophone,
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
        if (sessions.get(adapter.serverId)?.adapter !== adapter) return;
        const { callServerId } = state.snapshot;
        sessions.delete(adapter.serverId);
        if (callServerId === adapter.serverId) {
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
      if (state.snapshot.callServerId !== serverId) {
        return;
      }
      connectionRevision += 1;
      trace?.event(connected ? "found_host" : "lost_host");
      if (!connected) {
        state.transportReady = false;
        if (state.snapshot.phase === "starting") {
          void performLocalStop();
          return;
        }
        endCallWithoutHost();
        return;
      }
      clearTimeout(state.lostHostTimer);
      void resyncVoiceMode(serverId);
    },

    handleCapturePcm(chunk) {
      if (state.snapshot.phase === "disabled") {
        closeIdleMicrophone();
        return;
      }
      if (!state.snapshot.isVoiceMode || state.snapshot.isMuted) {
        return;
      }
      uploader.pushPcmChunk(chunk);
    },

    handleCaptureVolume(level) {
      if (state.snapshot.phase === "disabled" || state.snapshot.phase === "stopping") return;
      trace?.level(level, state.snapshot.isMuted);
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
        serverId !== state.snapshot.callServerId ||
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
      if (
        serverId !== state.snapshot.callServerId ||
        payload.agentId !== state.snapshot.activeAgentId ||
        state.snapshot.phase === "disabled" ||
        state.snapshot.phase === "stopping"
      ) {
        return;
      }
      if (payload.state === "error") {
        // The daemon already ended the session; only the local side is left to tear down.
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
        isRecording: payload.recording ?? null,
      });
    },

    async startVoice(serverId, agentId, options) {
      if (destroyed) throw new Error("Voice runtime destroyed");
      if (canMoveLiveCall(serverId, agentId)) {
        await moveLiveCall({ serverId, agentId });
        return;
      }
      const { session, live } = voiceHost(serverId);
      const sendBehavior = options?.sendBehavior ?? state.snapshot.sendBehavior;
      if (state.snapshot.phase !== "disabled" && state.snapshot.phase !== "stopping") {
        if (isSameAgent(activeAgent(), { serverId, agentId })) return;
        // A replacement (unlike a live move) ends the previous call, even while opening.
        void api
          .stopVoice()
          .catch((error) => console.warn("[VoiceRuntime] Previous call stop failed", error));
      }
      const generation = ++state.generation;
      let enabledCurrentVoiceMode = false;
      state.transportReady = false;
      patchSnapshot((prev) => ({
        ...prev,
        isVoiceSwitching: true,
        phase: "starting",
        isVoiceMode: false,
        sendBehavior,
        callServerId: serverId,
        activeServerId: serverId,
        activeAgentId: agentId,
        liveStatus: live ? "ready" : null,
        liveProvider: null,
        liveStartedAt: null,
      }));

      try {
        await deps.activateKeepAwake(KEEP_AWAKE_TAG).catch((error) => {
          console.warn("[VoiceRuntime] Failed to activate keep-awake:", error);
        });
        if (generation !== state.generation) {
          if (state.snapshot.phase === "disabled")
            await deps.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
          return;
        }
        await deps.engine.initialize();
        if (generation !== state.generation) return;
        await session.adapter.setVoiceMode(true, agentId, {
          sendBehavior,
          liveMode: state.snapshot.liveMode,
        });
        if (generation !== state.generation) return;
        enabledCurrentVoiceMode = true;
        await deps.engine.startCapture();
        if (state.generation !== generation) {
          closeIdleMicrophone();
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
        if (live) {
          rememberAgent({ serverId, agentId });
          startTrace();
        }
        sendChatView();
      } catch (error) {
        if (generation !== state.generation) return;
        const closing = performLocalStop();
        if (enabledCurrentVoiceMode) {
          await session.adapter.setVoiceMode(false).catch(() => undefined);
        }
        await closing;
        throw error;
      }
    },

    isHostConnected(serverId) {
      return sessions.get(serverId)?.connected === true;
    },

    getRecentAgents() {
      return state.recentAgents;
    },

    async stopVoice() {
      const activeSession = getActiveSession();
      const closing = performLocalStop();
      try {
        await activeSession?.adapter.setVoiceMode(false);
      } finally {
        await closing;
      }
    },

    async destroy() {
      destroyed = true;
      void api.stopVoice().catch(() => undefined);
      listeners.clear();
      telemetryListeners.clear();
      sessions.clear();
      await deps.engine.destroy();
    },

    toggleMute() {
      const nextMuted = deps.engine.toggleMute();
      trace?.event(nextMuted ? "muted" : "unmuted");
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

    setRecording(isOn) {
      const agentId = state.snapshot.activeAgentId;
      const session = getActiveSession();
      if (agentId && session?.connected) session.adapter.setLiveRecording(agentId, isOn);
    },

    noteForRecording(kind, detail) {
      trace?.event(kind, detail);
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
      const agent = activeAgent();
      if (!activeSession || !agent) {
        return;
      }
      await setLiveAgent(activeSession, agent);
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
      const agent = activeAgent();
      if (!state.snapshot.isVoiceMode || state.snapshot.liveStatus === null) {
        return;
      }
      if (!activeSession || !agent) {
        return;
      }
      patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: true }));
      try {
        await setLiveAgent(activeSession, agent);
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
      if (state.snapshot.callServerId !== serverId) {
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
        resetPlaybackState("interrupted");
        getActiveSession()?.adapter.setAssistantAudioPlaying(false);
        if (wasPlaying) {
          patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
        }
      } else if (isSpeaking && state.snapshot.sendBehavior !== "queue") {
        const shouldInterruptPlayback =
          state.snapshot.phase === "playing" || playback.groups.size > 0;
        resetPlaybackState("interrupted");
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
