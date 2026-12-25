import {
  buildSessionUpdate,
  grokRealtimeUrl,
  type GrokServerEvent,
  parseGrokEvent,
} from "./grok-protocol.js";
import {
  EMPTY_VOICE_EVENT,
  type ToolAnswerOptions,
  type VoiceCloseInfo,
  type VoiceFunctionCall,
  type VoiceModelConnection,
  type VoiceModelEvent,
  type VoiceModelSetup,
} from "./voice-model.js";
import { type LiveSocketFactory, VoiceSocket } from "./voice-socket.js";

/** PCM16 mono at 24 kHz. */
const OUTPUT_BYTES_PER_MS = 48;

/** One spoken piece of a response, and when the user hears it. */
interface SpokenItem {
  itemId: string;
  contentIndex: number;
  startsAt: number;
  durationMs: number;
  words: string;
}

export interface OpenGrokConnectionOptions {
  factory: LiveSocketFactory;
  /** The access token of the Grok login. */
  token: string;
  setup: VoiceModelSetup;
  timeoutMs?: number;
  onEvent: (event: VoiceModelEvent) => void;
  onClose: (info: VoiceCloseInfo) => void;
}

/**
 * One conversation on xAI's realtime API.
 *
 * Grok writes a whole answer within a second or two and leaves the playing to us, so this keeps a
 * clock of what the user has heard. The turn is reported complete when its audio has played, not
 * when it is written, and an interruption reports how much was heard: Grok forgets the rest, and
 * the transcript holds only what was said out loud.
 */
export class GrokLiveConnection implements VoiceModelConnection {
  private socket: VoiceSocket | null = null;
  private conversationId: string | null = null;
  private activeResponse: string | null = null;
  /** `response.create` was sent and its response has not started. */
  private responseRequested = false;
  /** A response is owed once the active one is over: only one may run at a time. */
  private responseOwed = false;
  /** Audio of these still arriving is dropped: the user talked over them. */
  private readonly droppedResponses = new Set<string>();
  private readonly spokenResponses = new Set<string>();
  /** The response each open call came with, and the calls it still waits for. */
  private readonly openCalls = new Map<string, string>();
  private spoken: SpokenItem[] = [];
  private playbackEndsAt = 0;
  private turnTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(private readonly options: OpenGrokConnectionOptions) {}

  static async open(options: OpenGrokConnectionOptions): Promise<GrokLiveConnection> {
    const connection = new GrokLiveConnection(options);
    connection.conversationId = options.setup.resumptionHandle;
    connection.socket = await VoiceSocket.open({
      label: "Grok",
      factory: options.factory,
      url: grokRealtimeUrl(options.setup.model, options.setup.resumptionHandle),
      headers: { Authorization: `Bearer ${options.token}` },
      secret: options.token,
      setupMessage: buildSessionUpdate(options.setup),
      timeoutMs: options.timeoutMs,
      onSetupMessage: (text) => {
        const event = parseGrokEvent(text);
        if (event?.type === "conversation") connection.conversationId = event.id;
        if (event?.type === "error") return new Error(`Grok refused the setup: ${event.message}`);
        return event?.type === "ready";
      },
      onMessage: (text) => {
        const event = parseGrokEvent(text);
        if (event) connection.onServerEvent(event);
      },
      onClose: (info) => {
        clearTimeout(connection.turnTimer);
        options.onClose(info);
      },
    });
    return connection;
  }

  sendAudio(base64Pcm16: string): boolean {
    return this.send({ type: "input_audio_buffer.append", audio: base64Pcm16 });
  }

  /** Grok finds the end of the user's turn itself, half a second after their last word. */
  endAudio(): boolean {
    return true;
  }

  say(text: string): boolean {
    const content = [{ type: "input_text", text }];
    const sent = this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content },
    });
    if (sent) this.requestResponse();
    return sent;
  }

  answerTool(
    call: VoiceFunctionCall,
    output: Record<string, unknown>,
    options: ToolAnswerOptions,
  ): boolean {
    const responseId = this.openCalls.get(call.id);
    this.openCalls.delete(call.id);
    const sent = this.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: call.id, output: JSON.stringify(output) },
    });
    if (options.silent) {
      // Nothing more is said, so the turn that made the call can be over now.
      if (this.responseOwed) this.requestResponse();
      this.scheduleTurnEnd();
      return sent;
    }
    // What Grok said with the call is enough, unless something went wrong.
    const saidEnough =
      options.nonBlocking &&
      !("error" in output) &&
      responseId !== undefined &&
      this.spokenResponses.has(responseId);
    if (sent && !saidEnough) this.requestResponse();
    return sent;
  }

  close(): void {
    clearTimeout(this.turnTimer);
    this.socket?.close();
  }

  private send(message: Record<string, unknown>): boolean {
    return this.socket?.send(message) ?? false;
  }

  /** Every call of a response is answered before Grok goes on, or it misses the other results. */
  private requestResponse(): void {
    if (this.activeResponse !== null || this.responseRequested || this.openCalls.size > 0) {
      this.responseOwed = true;
      return;
    }
    this.responseOwed = false;
    this.responseRequested = this.send({ type: "response.create" });
  }

  private emit(event: Partial<VoiceModelEvent>): void {
    this.options.onEvent({
      ...EMPTY_VOICE_EVENT,
      resumptionHandle: this.conversationId
        ? { newHandle: this.conversationId, resumable: true }
        : null,
      ...event,
    });
  }

  private onServerEvent(event: GrokServerEvent): void {
    switch (event.type) {
      case "conversation":
        this.conversationId = event.id;
        return;
      case "speech_started":
        this.onSpeechStarted();
        return;
      case "speech_stopped":
        this.emit({ voiceActivity: "end" });
        return;
      case "heard":
        // Two utterances in a row must not run into each other.
        if (event.text.trim()) this.emit({ inputTranscription: `${event.text.trim()} ` });
        return;
      case "response_started":
        this.activeResponse = event.id;
        this.responseRequested = false;
        this.responseOwed = false;
        return;
      case "response_done":
        this.onResponseDone(event.id, event.completed);
        return;
      case "audio":
        this.onAudio(event);
        return;
      case "words":
        if (this.droppedResponses.has(event.responseId)) return;
        this.itemFor(event.itemId, 0).words += event.text;
        return;
      case "tool_call":
        this.openCalls.set(event.call.id, event.responseId);
        this.emit({ toolCalls: [event.call] });
        return;
      case "error":
        this.responseRequested = false;
        this.emit({ warning: event.message });
        return;
      case "ready":
        return;
    }
  }

  private itemFor(itemId: string, contentIndex: number): SpokenItem {
    const known = this.spoken.find((item) => item.itemId === itemId);
    if (known) return known;
    const startsAt = Math.max(Date.now(), this.playbackEndsAt);
    const item = { itemId, contentIndex, startsAt, durationMs: 0, words: "" };
    this.spoken.push(item);
    return item;
  }

  private onAudio(event: Extract<GrokServerEvent, { type: "audio" }>): void {
    if (this.droppedResponses.has(event.responseId)) return;
    this.spokenResponses.add(event.responseId);
    const item = this.itemFor(event.itemId, event.contentIndex);
    if (item.durationMs === 0) item.startsAt = Math.max(Date.now(), this.playbackEndsAt);
    item.durationMs += Buffer.byteLength(event.audio, "base64") / OUTPUT_BYTES_PER_MS;
    this.playbackEndsAt = item.startsAt + item.durationMs;
    this.emit({ audioChunks: [event.audio] });
  }

  private onResponseDone(id: string, completed: boolean): void {
    if (this.activeResponse === id) this.activeResponse = null;
    if (this.responseOwed) this.requestResponse();
    // The user talked over it, and that is already reported.
    if (this.droppedResponses.delete(id)) return;
    if (!completed && this.spoken.length === 0) {
      // Talked over before it said anything: the user's words go on.
      this.emit({ interrupted: true });
      return;
    }
    this.scheduleTurnEnd();
  }

  private scheduleTurnEnd(): void {
    clearTimeout(this.turnTimer);
    // The result of a silent tool call is still to be spoken: the turn goes on.
    if (this.activeResponse !== null || this.responseRequested) return;
    if (this.spoken.length === 0 && this.openCalls.size > 0) return;
    const left = this.options.setup.audible ? this.playbackEndsAt - Date.now() : 0;
    if (left > 0) {
      this.turnTimer = setTimeout(() => this.scheduleTurnEnd(), left);
      return;
    }
    const outputTranscription = this.spoken.map((item) => item.words.trim()).join(" ");
    this.spoken = [];
    this.emit({ outputTranscription: outputTranscription || null, turnComplete: true });
  }

  /** The user talks: whatever is still playing stops, and Grok learns how much of it was heard. */
  private onSpeechStarted(): void {
    clearTimeout(this.turnTimer);
    const now = Date.now();
    if (this.activeResponse !== null) this.droppedResponses.add(this.activeResponse);
    const playing = this.spoken.length > 0;
    const heard: string[] = [];
    for (const item of this.spoken) {
      const heardMs = Math.max(0, Math.min(item.durationMs, now - item.startsAt));
      if (heardMs >= item.durationMs) {
        heard.push(item.words.trim());
        continue;
      }
      heard.push(wordsHeard(item, heardMs));
      this.send({
        type: "conversation.item.truncate",
        item_id: item.itemId,
        content_index: item.contentIndex,
        audio_end_ms: Math.floor(heardMs),
      });
    }
    this.spoken = [];
    this.playbackEndsAt = 0;
    const outputTranscription = heard.filter(Boolean).join(" ") || null;
    this.emit({ voiceActivity: "start", interrupted: playing, outputTranscription });
  }
}

/** The words of an item spoken in its first `heardMs`, judged by how much of its time that is. */
function wordsHeard(item: SpokenItem, heardMs: number): string {
  if (heardMs <= 0 || item.durationMs === 0) return "";
  const words = item.words.trim().split(/\s+/);
  const count = Math.round((heardMs / item.durationMs) * words.length);
  return count === 0 ? "" : `${words.slice(0, count).join(" ")}…`;
}
