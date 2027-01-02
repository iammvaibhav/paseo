// Structured output (`response_format`) pass-through.
//
// pi-ai's `streamSimple` has no typed option for structured output, so the
// format rides on the `onPayload` hook: the provider builds its wire body, and
// the hook adds the format in that wire's own shape just before it is sent.
// Only wires that take a format are listed; every other API still drops it.
import type { Api } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";

type FormatWire = "chat" | "responses";

/**
 * The wire an API sends, when that wire carries a structured-output format:
 * Chat Completions takes `response_format`, the Responses API takes
 * `text.format`. `grok-build-cli` is the Responses transport under a private
 * API id (vendor/omp-grok-build/stream.ts), and Codex sends Responses bodies
 * over SSE and websocket alike.
 */
export function responseFormatWire(api: Api): FormatWire | undefined {
	switch (api) {
		case "openai-completions":
			return "chat";
		case "openai-responses":
		case "openai-codex-responses":
		case "grok-build-cli":
			return "responses";
		default:
			return undefined;
	}
}

/**
 * Chat `response_format` -> Responses `text.format`. The Responses API flattens
 * `json_schema`: `{type, name, schema, strict, description}` instead of
 * `{type, json_schema: {...}}`. Returns undefined for a format it cannot map.
 */
export function toResponsesFormat(format: unknown): Record<string, unknown> | undefined {
	if (!isRecord(format)) return undefined;
	if (format.type === "text" || format.type === "json_object") return { type: format.type };
	if (format.type !== "json_schema" || !isRecord(format.json_schema)) return undefined;
	const { name, schema, strict, description } = format.json_schema;
	if (typeof name !== "string" || !isRecord(schema)) return undefined;
	return {
		type: "json_schema",
		name,
		schema,
		...(typeof strict === "boolean" ? { strict } : {}),
		...(typeof description === "string" ? { description } : {}),
	};
}

/** The `onPayload` hook that adds `format` to a wire body, or undefined when the wire cannot carry it. */
export function responseFormatHook(api: Api, format: unknown): ((payload: unknown) => unknown) | undefined {
	const wire = responseFormatWire(api);
	if (wire === "chat") {
		return payload => (isRecord(payload) ? { ...payload, response_format: format } : undefined);
	}
	if (wire === "responses") {
		const textFormat = toResponsesFormat(format);
		if (!textFormat) return undefined;
		return payload => {
			if (!isRecord(payload)) return undefined;
			const text = isRecord(payload.text) ? payload.text : {};
			return { ...payload, text: { ...text, format: textFormat } };
		};
	}
	return undefined;
}
