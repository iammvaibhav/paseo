import { describe, expect, test } from "bun:test";
import { responseFormatHook } from "./response-format";

const schemaFormat = {
	type: "json_schema",
	json_schema: {
		name: "probe",
		strict: true,
		schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
	},
};

describe("responseFormatHook", () => {
	test("Responses wires get a flattened text.format and keep other text options", () => {
		const hook = responseFormatHook("grok-build-cli", schemaFormat);
		expect(hook?.({ model: "grok-4.7", input: [], text: { verbosity: "low" } })).toEqual({
			model: "grok-4.7",
			input: [],
			text: {
				verbosity: "low",
				format: {
					type: "json_schema",
					name: "probe",
					strict: true,
					schema: schemaFormat.json_schema.schema,
				},
			},
		});
	});

	test("Chat Completions wires get response_format unchanged", () => {
		const hook = responseFormatHook("openai-completions", schemaFormat);
		expect(hook?.({ model: "m", messages: [] })).toEqual({ model: "m", messages: [], response_format: schemaFormat });
	});

	test("json_object maps to the Responses shape", () => {
		const hook = responseFormatHook("openai-codex-responses", { type: "json_object" });
		expect(hook?.({ input: [] })).toEqual({ input: [], text: { format: { type: "json_object" } } });
	});

	test("APIs without a format field and unmappable formats get no hook", () => {
		expect(responseFormatHook("anthropic-messages", schemaFormat)).toBeUndefined();
		expect(responseFormatHook("openai-responses", { type: "json_schema" })).toBeUndefined();
	});
});
