import type { VoiceLiveScreenAction } from "@getpaseo/protocol/messages";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { OwnedOperation, SessionDelivery } from "../owned-subscriptions/index.js";
import { LiveVoiceSession, type LiveVoiceHostDeps } from "./live/index.js";
import { ScreenRequests } from "./live/screen-requests.js";
import { VoiceSession, type VoiceSessionOptions } from "./voice-session.js";

type VoiceMessage = Extract<
  SessionInboundMessage,
  {
    type:
      | "voice_audio_chunk"
      | "abort_request"
      | "audio_played"
      | "set_voice_mode"
      | "dictation_stream_start"
      | "dictation_stream_chunk"
      | "dictation_stream_finish"
      | "dictation_stream_cancel";
  }
>;

interface ActiveVoiceSource {
  voice: VoiceSession;
  /** The Gemini Live conversation this socket has in voice mode, when live voice runs on the host. */
  live: LiveVoiceSession | null;
  owner: OwnedOperation;
  pending: Set<Promise<void>>;
  closing: boolean;
}

/** Audio conversations belong to their requesting socket, including bootstrap and finalization. */
export class VoiceSessions {
  private readonly sources = new Map<object, ActiveVoiceSource>();
  private readonly screenRequests: ScreenRequests;

  constructor(
    private readonly options: VoiceSessionOptions,
    private readonly delivery: SessionDelivery,
    private readonly demandChanged: () => void,
    /** Present when this daemon can run voice mode on Gemini Live. */
    private readonly liveHost?: LiveVoiceHostDeps,
  ) {
    this.screenRequests = new ScreenRequests(options.logger);
  }

  get hasDemand(): boolean {
    return [...this.sources.values()].some((source) => !source.closing);
  }

  handleMessage(message: VoiceMessage): Promise<void> {
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Voice request has no source");
    const existing = this.sources.get(source);
    if (existing?.closing) return existing.owner.release().then(() => this.handleMessage(message));
    const active = existing ?? this.startSource(source);
    const pending = Promise.resolve().then(() => {
      return active.closing
        ? this.emitClosingDictationError(message)
        : this.dispatch(active, message);
    });
    active.pending.add(pending);
    const finished = () => {
      active.pending.delete(pending);
      this.releaseIdle(active);
      return undefined;
    };
    void pending.then(finished, finished);
    return pending;
  }

  /** What the user has on screen, for this socket's live session; dropped when there is none. */
  handleLiveView(
    message: Extract<SessionInboundMessage, { type: "voice.live.report_view.request" }>,
  ): void {
    this.currentLive()?.setView(message.agentId, { seq: message.seq, atLatest: message.atLatest });
  }

  /** Holds or lets go of relay mode's sending, for this socket's live session. */
  handleRelayHold(
    message: Extract<SessionInboundMessage, { type: "voice.live.set_relay_hold.request" }>,
  ): void {
    this.currentLive()?.setRelayHold(message.agentId, message.held);
  }

  /** What came of something the voice asked a client to do on its screen. */
  handleScreenAnswer(
    message: Extract<SessionInboundMessage, { type: "voice.live.screen.response" }>,
  ): void {
    this.screenRequests.answer(message.requestId, message.result, message.failure);
  }

  /** The recording of this socket's live call: whether it goes on, and what the client saw. */
  handleRecording(
    message: Extract<
      SessionInboundMessage,
      { type: "voice.live.set_recording.request" | "voice.live.report_client.request" }
    >,
  ): void {
    const live = this.currentLive();
    if (message.type === "voice.live.report_client.request") live?.noteClient(message.events);
    else live?.setRecording(message.on);
  }

  private currentLive(): LiveVoiceSession | null {
    const source = this.delivery.currentSource;
    const live = source ? this.sources.get(source)?.live : null;
    return live?.isActive ? live : null;
  }

  private startSource(source: object): ActiveVoiceSource {
    const owner = this.delivery.operation(isVoiceOutput, async () => {
      active.closing = true;
      this.demandChanged();
      // Cancel input immediately; restore agent configuration after bootstrap has settled.
      try {
        active.voice.cancel();
      } finally {
        await Promise.allSettled(active.pending);
        await Promise.allSettled([active.live?.stop(), active.voice.cleanup()]);
      }
      if (this.sources.get(source) === active) this.sources.delete(source);
    });
    const active: ActiveVoiceSource = {
      owner,
      pending: new Set(),
      closing: false,
      live: null,
      voice: new VoiceSession({
        ...this.options,
        host: { ...this.options.host, emit: (message) => owner.emit(message) },
        onIdle: () => this.releaseIdle(active),
      }),
    };
    this.sources.set(source, active);
    this.demandChanged();
    return active;
  }

  private releaseIdle(source: ActiveVoiceSource): void {
    if (
      source.closing ||
      source.pending.size > 0 ||
      source.voice.hasDemand ||
      source.live?.isActive === true
    ) {
      return;
    }
    void source.owner
      .release()
      .catch((error) =>
        this.options.logger.error({ err: error }, "Failed to release voice source"),
      );
  }

  private async emitClosingDictationError(message: VoiceMessage): Promise<void> {
    if (
      message.type !== "dictation_stream_start" &&
      message.type !== "dictation_stream_chunk" &&
      message.type !== "dictation_stream_finish"
    ) {
      return;
    }
    let owner: OwnedOperation;
    try {
      owner = this.delivery.operation(isVoiceOutput, () => {});
    } catch {
      // Socket is already detached/closed; nothing can be delivered.
      return;
    }
    try {
      owner.emit({
        type: "dictation_stream_error",
        payload: {
          dictationId: message.dictationId,
          error: "Voice session is closing",
          retryable: true,
        },
      });
    } finally {
      await owner.release();
    }
  }

  private async dispatch(active: ActiveVoiceSource, message: VoiceMessage): Promise<void> {
    const live = active.live?.isActive ? active.live : null;
    switch (message.type) {
      case "voice_audio_chunk":
        if (live) return live.handleAudioChunk(message.audio, message.format, message.isLast);
        return active.voice.handleAudioChunk(message);
      case "abort_request":
        // Gemini Live handles barge-in itself; there is no pipeline run or playback queue to abort.
        if (live) return;
        return active.voice.handleAbort();
      case "audio_played":
        // Streamed live audio is not acknowledged.
        if (live) return;
        return active.voice.handleAudioPlayed(message.id);
      case "set_voice_mode":
        if (this.liveHost && (message.enabled ? this.liveHost.getConfig().enabled : live)) {
          return this.handleLiveSetVoiceMode(active, this.liveHost, message);
        }
        return active.voice.handleSetVoiceMode(message.enabled, message.agentId, message.requestId);
      case "dictation_stream_start":
        return active.voice.handleDictationStreamStart(message);
      case "dictation_stream_chunk":
        return active.voice.handleDictationChunk({
          dictationId: message.dictationId,
          seq: message.seq,
          audioBase64: message.audio,
          format: message.format,
        });
      case "dictation_stream_finish":
        return active.voice.handleDictationFinish(message.dictationId, message.finalSeq);
      case "dictation_stream_cancel":
        return active.voice.handleDictationCancel(message.dictationId);
    }
  }

  private async handleLiveSetVoiceMode(
    active: ActiveVoiceSource,
    liveHost: LiveVoiceHostDeps,
    message: Extract<VoiceMessage, { type: "set_voice_mode" }>,
  ): Promise<void> {
    const respond = (live: LiveVoiceSession | null, error: string | null) => {
      if (!message.requestId) return;
      active.owner.emit({
        type: "set_voice_mode_response",
        payload: {
          requestId: message.requestId,
          enabled: error === null && message.enabled,
          agentId: error === null && message.enabled ? (live?.agentId ?? null) : null,
          accepted: error === null,
          error,
        },
      });
    };
    if (!message.enabled) {
      const previous = active.live;
      active.live = null;
      await previous?.stop();
      respond(null, null);
      return;
    }
    const agentId = message.agentId?.trim() ?? "";
    if (!agentId) {
      respond(null, "set_voice_mode: agentId is required");
      return;
    }
    if (active.live?.isActive) {
      // A running session moves to another agent on this host without ending the conversation.
      // COMPAT(liveVoiceModes): a client without modes re-sends without liveMode; the mode stays.
      const live = active.live;
      const mode = message.liveMode ?? live.mode;
      try {
        await live.switchAgent(agentId, message.agentServerId);
        await live.setMode(mode);
      } catch (error) {
        respond(null, error instanceof Error ? error.message : "Failed to switch live voice");
        return;
      }
      respond(live, null);
      return;
    }
    const previous = active.live;
    active.live = null;
    await previous?.stop();
    const { createCallAgents, ...host } = liveHost;
    const session = new LiveVoiceSession({
      ...host,
      agents: createCallAgents(),
      emit: (outbound) => active.owner.emit(outbound),
      ...(message.liveScreen
        ? {
            askScreen: (callAgentId: string, action: VoiceLiveScreenAction) =>
              this.screenRequests.ask(callAgentId, action, (request) => active.owner.emit(request)),
          }
        : {}),
      onEnded: () => {
        if (active.live === session) active.live = null;
        this.releaseIdle(active);
      },
    });
    active.live = session;
    try {
      await session.start(agentId, message.liveMode ?? "assistant", message.agentServerId);
    } catch (error) {
      if (active.live === session) active.live = null;
      respond(null, error instanceof Error ? error.message : "Failed to start live voice");
      return;
    }
    if (active.closing) {
      await session.stop();
      return;
    }
    respond(session, null);
  }
}

function isVoiceOutput(message: SessionOutboundMessage): boolean {
  switch (message.type) {
    case "audio_output":
    case "transcription_result":
    case "voice_input_state":
    case "voice.live.status":
    case "voice.live.screen.request":
    case "set_voice_mode_response":
    case "dictation_stream_ack":
    case "dictation_stream_partial":
    case "dictation_stream_final":
    case "dictation_stream_error":
    case "dictation_stream_finish_accepted":
    case "activity_log":
      return true;
    default:
      return false;
  }
}
