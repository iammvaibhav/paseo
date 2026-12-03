import { z } from "zod";

/** Wire builders and parsers for the Gemini Live (BidiGenerateContent) websocket. */

export const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export const INPUT_AUDIO_MIME = "audio/pcm;rate=16000";
export const INPUT_SAMPLE_RATE = 16_000;
export const OUTPUT_SAMPLE_RATE = 24_000;

export type ToolBehavior = "BLOCKING" | "NON_BLOCKING";

type FunctionParameter =
  | { type: "STRING" | "INTEGER"; description: string }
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

export interface GeminiSetupInput {
  model: string;
  voice: string;
  systemInstruction: string;
  tools: FunctionDeclaration[];
  resumptionHandle?: string | null;
}

export function buildSetupMessage(input: GeminiSetupInput): Record<string, unknown> {
  // FAST mode only: never send thinkingConfig, tool calls do not arrive with it.
  return {
    setup: {
      model: input.model.startsWith("models/") ? input.model : `models/${input.model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: input.voice } } },
      },
      systemInstruction: { parts: [{ text: input.systemInstruction }] },
      // Relay mode declares no tools, so its setup carries none.
      ...(input.tools.length > 0 ? { tools: [{ functionDeclarations: input.tools }] } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: input.resumptionHandle ? { handle: input.resumptionHandle } : {},
      contextWindowCompression: { slidingWindow: {} },
    },
  };
}

export function buildAudioInput(base64Pcm16: string): Record<string, unknown> {
  return { realtimeInput: { audio: { mimeType: INPUT_AUDIO_MIME, data: base64Pcm16 } } };
}

export function buildTextInput(text: string): Record<string, unknown> {
  return { realtimeInput: { text } };
}

export interface ToolResponseInput {
  id: string;
  name: string;
  output: Record<string, unknown>;
  /** Only meaningful for NON_BLOCKING calls. */
  scheduling?: "WHEN_IDLE" | "INTERRUPT" | "SILENT";
}

export function buildToolResponse(response: ToolResponseInput): Record<string, unknown> {
  return {
    toolResponse: {
      functionResponses: [
        {
          id: response.id,
          name: response.name,
          response: {
            output: response.output,
            ...(response.scheduling ? { scheduling: response.scheduling } : {}),
          },
        },
      ],
    },
  };
}

export interface GeminiFunctionCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface GeminiUsageMetadata {
  totalTokenCount?: number;
  promptTokenCount?: number;
  responseTokenCount?: number;
}

/** The server messages the engine acts on, parsed from one websocket frame. */
export interface GeminiServerEvent {
  setupComplete: boolean;
  resumptionHandle: { newHandle: string; resumable: boolean } | null;
  goAway: boolean;
  voiceActivity: "start" | "end" | null;
  audioChunks: string[];
  inputTranscription: string | null;
  outputTranscription: string | null;
  interrupted: boolean;
  turnComplete: boolean;
  toolCalls: GeminiFunctionCall[];
  usage: GeminiUsageMetadata | null;
}

const FunctionCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()).catch({}),
});

const TextFragmentSchema = z.object({ text: z.string().optional() });

// Every field is optional and unknown fields are ignored: Gemini adds fields freely, and one
// frame usually carries only one of these members.
const ServerMessageSchema = z.object({
  setupComplete: z.unknown().optional(),
  sessionResumptionUpdate: z
    .object({ newHandle: z.string().optional(), resumable: z.boolean().optional() })
    .optional(),
  goAway: z.unknown().optional(),
  voiceActivity: z.object({ type: z.string().optional() }).optional(),
  serverContent: z
    .object({
      modelTurn: z
        .object({
          parts: z
            .array(
              z.object({
                inlineData: z
                  .object({ mimeType: z.string().optional(), data: z.string().optional() })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      inputTranscription: TextFragmentSchema.optional(),
      outputTranscription: TextFragmentSchema.optional(),
      interrupted: z.boolean().optional(),
      turnComplete: z.boolean().optional(),
    })
    .optional(),
  toolCall: z.object({ functionCalls: z.array(z.unknown()).optional() }).optional(),
  usageMetadata: z
    .object({
      totalTokenCount: z.number().optional(),
      promptTokenCount: z.number().optional(),
      responseTokenCount: z.number().optional(),
    })
    .optional(),
});

type ServerMessage = z.infer<typeof ServerMessageSchema>;

function voiceActivityOf(type: string | undefined): GeminiServerEvent["voiceActivity"] {
  if (type === "ACTIVITY_START") return "start";
  if (type === "ACTIVITY_END") return "end";
  return null;
}

function audioChunksOf(content: ServerMessage["serverContent"]): string[] {
  const chunks: string[] = [];
  for (const part of content?.modelTurn?.parts ?? []) {
    const inline = part.inlineData;
    if (inline?.data && (inline.mimeType ?? "").startsWith("audio/")) chunks.push(inline.data);
  }
  return chunks;
}

function toolCallsOf(message: ServerMessage): GeminiFunctionCall[] {
  return (message.toolCall?.functionCalls ?? []).flatMap((call) => {
    const parsedCall = FunctionCallSchema.safeParse(call);
    return parsedCall.success ? [parsedCall.data] : [];
  });
}

export function parseServerMessage(raw: string): GeminiServerEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = ServerMessageSchema.safeParse(json);
  if (!parsed.success) return null;
  const message = parsed.data;
  const content = message.serverContent;
  const update = message.sessionResumptionUpdate;
  return {
    setupComplete: message.setupComplete !== undefined,
    resumptionHandle: update?.newHandle
      ? { newHandle: update.newHandle, resumable: update.resumable === true }
      : null,
    goAway: message.goAway !== undefined,
    voiceActivity: voiceActivityOf(message.voiceActivity?.type),
    audioChunks: audioChunksOf(content),
    inputTranscription: content?.inputTranscription?.text ?? null,
    outputTranscription: content?.outputTranscription?.text ?? null,
    interrupted: content?.interrupted === true,
    turnComplete: content?.turnComplete === true,
    toolCalls: toolCallsOf(message),
    usage: message.usageMetadata ?? null,
  };
}

/** Remove anything that looks like a credential before text is logged or emitted. */
export function scrubSecrets(text: string, knownSecret?: string | null): string {
  let out = text;
  if (knownSecret && knownSecret.length >= 8) out = out.split(knownSecret).join("[redacted]");
  return out
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\bkey=[^&\s"']+/gi, "key=[redacted]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]");
}
