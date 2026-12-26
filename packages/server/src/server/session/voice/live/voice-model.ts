/** What the session needs from a realtime voice model, whichever provider runs it. */

export type VoiceProviderId = "gemini" | "grok";

export const VOICE_PROVIDER_LABELS: Record<VoiceProviderId, string> = {
  gemini: "Gemini",
  grok: "Grok",
};

/** Both providers take PCM16 mono at 16 kHz and answer in PCM16 mono at 24 kHz. */
export const INPUT_SAMPLE_RATE = 16_000;

/** Whether the model waits for a tool's answer or goes on talking. */
export type ToolBehavior = "BLOCKING" | "NON_BLOCKING";

type FunctionParameter =
  | { type: "STRING" | "INTEGER" | "BOOLEAN"; description: string }
  | { type: "ARRAY"; items: { type: "STRING" | "INTEGER" }; description: string };

export interface FunctionDeclaration {
  name: string;
  description: string;
  behavior: ToolBehavior;
  parameters: {
    type: "OBJECT";
    properties: Record<string, FunctionParameter>;
    required?: string[];
  };
}

export interface VoiceFunctionCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** One step of the conversation, as the session acts on it. */
export interface VoiceModelEvent {
  resumptionHandle: { newHandle: string; resumable: boolean } | null;
  /** The provider closes this connection soon. */
  goAway: boolean;
  voiceActivity: "start" | "end" | null;
  /** Base64 PCM16 mono at 24 kHz. */
  audioChunks: string[];
  inputTranscription: string | null;
  outputTranscription: string | null;
  interrupted: boolean;
  /** The model has finished its turn and the user has heard it. */
  turnComplete: boolean;
  toolCalls: VoiceFunctionCall[];
  /** Tokens of this step, where the provider counts them. */
  tokens: number;
  /** Something the provider complained about while the call goes on. */
  warning: string | null;
}

export const EMPTY_VOICE_EVENT: VoiceModelEvent = {
  resumptionHandle: null,
  goAway: false,
  voiceActivity: null,
  audioChunks: [],
  inputTranscription: null,
  outputTranscription: null,
  interrupted: false,
  turnComplete: false,
  toolCalls: [],
  tokens: 0,
  warning: null,
};

export interface VoiceCloseInfo {
  code: number;
  reason: string;
}

export interface VoiceModelSetup {
  model: string;
  voice: string;
  systemInstruction: string;
  tools: FunctionDeclaration[];
  resumptionHandle: string | null;
  /** The model's voice is played to the user. Relay mode plays nothing. */
  audible: boolean;
}

export interface ToolAnswerOptions {
  /** The model went on talking after the call. */
  nonBlocking: boolean;
  /** The model takes the answer in and says nothing about it. */
  silent?: boolean;
}

/** An open conversation with a voice model. Every sender returns false when the line is down. */
export interface VoiceModelConnection {
  sendAudio(base64Pcm16: string): boolean;
  /** The user let go of the microphone: end their turn now where the provider can. */
  endAudio(): boolean;
  /** Gives the model a text to react to out loud. */
  say(text: string): boolean;
  /** `nonBlocking`: the model may already have said something about the call. */
  answerTool(
    call: VoiceFunctionCall,
    output: Record<string, unknown>,
    options: ToolAnswerOptions,
  ): boolean;
  close(): void;
}

/** The provider turned the login or the call down. Trying again would only be refused again. */
export class VoiceProviderRefusedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "VoiceProviderRefusedError";
  }
}
