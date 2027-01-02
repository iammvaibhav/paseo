import {
  buildAudioInput,
  buildSetupMessage,
  buildTextInput,
  buildToolResponse,
  GEMINI_LIVE_URL,
  parseServerMessage,
} from "./gemini-protocol.js";
import type {
  ToolAnswerOptions,
  VoiceCloseInfo,
  VoiceFunctionCall,
  VoiceModelConnection,
  VoiceModelEvent,
  VoiceModelSetup,
} from "./voice-model.js";
import { type LiveSocketFactory, VoiceSocket } from "./voice-socket.js";

export interface OpenGeminiConnectionOptions {
  factory: LiveSocketFactory;
  apiKey: string;
  setup: VoiceModelSetup;
  timeoutMs?: number;
  onEvent: (event: VoiceModelEvent) => void;
  onClose: (info: VoiceCloseInfo) => void;
}

/** One Gemini Live websocket. Gemini paces its own turns, so events pass through as they come. */
export class GeminiLiveConnection implements VoiceModelConnection {
  private constructor(private readonly socket: VoiceSocket) {}

  static async open(options: OpenGeminiConnectionOptions): Promise<GeminiLiveConnection> {
    const socket = await VoiceSocket.open({
      label: "Gemini Live",
      factory: options.factory,
      url: GEMINI_LIVE_URL,
      headers: { "x-goog-api-key": options.apiKey },
      secret: options.apiKey,
      setupMessage: buildSetupMessage(options.setup),
      timeoutMs: options.timeoutMs,
      onSetupMessage: (text) => parseServerMessage(text)?.setupComplete === true,
      onMessage: (text) => {
        const event = parseServerMessage(text);
        if (event) options.onEvent(event);
      },
      onClose: options.onClose,
    });
    return new GeminiLiveConnection(socket);
  }

  sendAudio(base64Pcm16: string): boolean {
    return this.socket.send(buildAudioInput(base64Pcm16));
  }

  endAudio(): boolean {
    return this.socket.send({ realtimeInput: { audioStreamEnd: true } });
  }

  say(text: string): boolean {
    return this.socket.send(buildTextInput(text));
  }

  answerTool(
    call: VoiceFunctionCall,
    output: Record<string, unknown>,
    options: ToolAnswerOptions,
  ): boolean {
    let scheduling: "WHEN_IDLE" | "SILENT" | undefined;
    if (options.nonBlocking) scheduling = options.silent ? "SILENT" : "WHEN_IDLE";
    return this.socket.send(
      buildToolResponse({ id: call.id, name: call.name, output, scheduling }),
    );
  }

  close(): void {
    this.socket.close();
  }
}
