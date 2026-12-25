import { z } from "zod";
import {
  type FunctionDeclaration,
  INPUT_SAMPLE_RATE,
  type VoiceFunctionCall,
  type VoiceModelSetup,
} from "./voice-model.js";

/**
 * Wire builders and parsers for xAI's documented realtime endpoint
 * (https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech).
 */

const GROK_REALTIME_URL = "wss://api.x.ai/v1/realtime";
const OUTPUT_SAMPLE_RATE = 24_000;

export function grokRealtimeUrl(model: string, conversationId: string | null): string {
  const url = new URL(GROK_REALTIME_URL);
  url.searchParams.set("model", model);
  if (conversationId) url.searchParams.set("conversation_id", conversationId);
  return url.href;
}

/** xAI takes JSON schema, which spells the types in lower case. */
function toolOf(tool: FunctionDeclaration): Record<string, unknown> {
  const properties = Object.entries(tool.parameters.properties).map(([name, parameter]) => [
    name,
    parameter.type === "ARRAY"
      ? {
          type: "array",
          items: { type: parameter.items.type.toLowerCase() },
          description: parameter.description,
        }
      : { type: parameter.type.toLowerCase(), description: parameter.description },
  ]);
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(properties),
      ...(tool.parameters.required ? { required: tool.parameters.required } : {}),
    },
  };
}

export function buildSessionUpdate(setup: VoiceModelSetup): Record<string, unknown> {
  return {
    type: "session.update",
    session: {
      voice: setup.voice,
      instructions: setup.systemInstruction,
      turn_detection: { type: "server_vad" },
      resumption: { enabled: true },
      audio: {
        input: { format: { type: "audio/pcm", rate: INPUT_SAMPLE_RATE } },
        output: { format: { type: "audio/pcm", rate: OUTPUT_SAMPLE_RATE } },
      },
      tools: setup.tools.map(toolOf),
    },
  };
}

export type GrokServerEvent =
  | { type: "conversation"; id: string }
  | { type: "ready" }
  | { type: "speech_started" }
  | { type: "speech_stopped" }
  | { type: "heard"; text: string }
  | { type: "response_started"; id: string }
  | { type: "response_done"; id: string; completed: boolean }
  | { type: "audio"; responseId: string; itemId: string; contentIndex: number; audio: string }
  | { type: "words"; responseId: string; itemId: string; text: string }
  | { type: "tool_call"; responseId: string; call: VoiceFunctionCall }
  | { type: "error"; message: string };

// Unknown fields are ignored: xAI adds fields freely, and only these are used.
const ServerEventSchema = z.object({
  type: z.string(),
  conversation: z.object({ id: z.string() }).optional(),
  transcript: z.string().optional(),
  response: z.object({ id: z.string(), status: z.string().optional() }).optional(),
  response_id: z.string().optional(),
  item_id: z.string().optional(),
  content_index: z.number().optional(),
  delta: z.string().optional(),
  call_id: z.string().optional(),
  name: z.string().optional(),
  arguments: z.string().optional(),
  error: z
    .object({ message: z.string().optional(), code: z.string().nullable().optional() })
    .optional(),
});

function argumentsOf(json: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type WireEvent = z.infer<typeof ServerEventSchema>;

function audioOf(event: WireEvent): GrokServerEvent | null {
  if (!event.delta) return null;
  return {
    type: "audio",
    responseId: event.response_id ?? "",
    itemId: event.item_id ?? "",
    contentIndex: event.content_index ?? 0,
    audio: event.delta,
  };
}

/** What each of xAI's events means to the connection; the many others are not needed. */
const READERS: Record<string, (event: WireEvent) => GrokServerEvent | null> = {
  "conversation.created": ({ conversation }) =>
    conversation ? { type: "conversation", id: conversation.id } : null,
  "session.updated": () => ({ type: "ready" }),
  "input_audio_buffer.speech_started": () => ({ type: "speech_started" }),
  "input_audio_buffer.speech_stopped": () => ({ type: "speech_stopped" }),
  "conversation.item.input_audio_transcription.completed": ({ transcript }) => ({
    type: "heard",
    text: transcript ?? "",
  }),
  "response.created": ({ response }) =>
    response ? { type: "response_started", id: response.id } : null,
  "response.done": ({ response }) =>
    response
      ? {
          type: "response_done",
          id: response.id,
          completed: (response.status ?? "completed") === "completed",
        }
      : null,
  // xAI documents both names for the audio.
  "response.output_audio.delta": audioOf,
  "response.audio.delta": audioOf,
  "response.output_audio_transcript.delta": (event) =>
    event.delta
      ? {
          type: "words",
          responseId: event.response_id ?? "",
          itemId: event.item_id ?? "",
          text: event.delta,
        }
      : null,
  "response.function_call_arguments.done": (event) =>
    event.call_id && event.name
      ? {
          type: "tool_call",
          responseId: event.response_id ?? "",
          call: { id: event.call_id, name: event.name, args: argumentsOf(event.arguments) },
        }
      : null,
  error: ({ error }) => ({ type: "error", message: error?.message ?? error?.code ?? "unknown" }),
};

export function parseGrokEvent(raw: string): GrokServerEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const event = ServerEventSchema.safeParse(json).data;
  return event ? (READERS[event.type]?.(event) ?? null) : null;
}
