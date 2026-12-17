// HTTP front: routes per contract, CORS, embedded UI files, request records.
import indexHtml from "../public/index.html" with { type: "file" };
import appCss from "../public/app.css" with { type: "file" };
// @ts-expect-error TS7016: plain browser script, imported only for its file path.
import appJs from "../public/app.js" with { type: "file" };
import { AuthGatewaySessionStateStore } from "@oh-my-pi/pi-ai/auth-gateway/session-state";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import { corsHeaders, withCors } from "@oh-my-pi/pi-ai/auth-gateway/http";
import { parseBind } from "@oh-my-pi/pi-ai/utils/parse-bind";
import { aliasFor, readRoutingConfig } from "./accounts";
import { bootProxy, defaultModelFor, PROVIDER_LABELS, PROVIDERS, VERSION } from "./boot";
import type { Boot, ProviderId } from "./boot";
import { handleChat, ROUTES } from "./dispatch";
import { responseFormatWire } from "./response-format";
import { getRecord, listRecords } from "./records";
import { defaultSelector, thinkingSelectors } from "./thinking";

const OMP_HEADERS = [
	"x-omp-request-id",
	"x-omp-provider",
	"x-omp-model",
	"x-omp-session-id",
	"x-omp-session-source",
	"x-omp-account",
	"x-omp-credential-id",
	"x-omp-proxy-overhead-ms",
	"x-omp-thinking",
	"x-omp-thinking-source",
];

function corsWithOmp(req: Request): Record<string, string> {
	const base = corsHeaders(req);
	const expose = base["Access-Control-Expose-Headers"] ?? "";
	return { ...base, "Access-Control-Expose-Headers": `${expose}, ${OMP_HEADERS.join(", ")}` };
}

function withProxyCors(response: Response, req: Request): Response {
	const headed = withCors(response, req);
	const headers = new Headers(headed.headers);
	const extra = corsWithOmp(req);
	for (const key of Object.keys(extra)) headers.set(key, extra[key]);
	return new Response(headed.body, { status: headed.status, statusText: headed.statusText, headers });
}

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

function peerOf(req: Request): string {
	const fwd = req.headers.get("x-forwarded-for");
	if (fwd) return fwd.split(",")[0].trim();
	return req.headers.get("x-real-ip") ?? "unknown";
}

function bindTarget(): { hostname: string; port: number } {
	return parseBind(process.env.OMP_PROXY_BIND ?? "127.0.0.1:4317");
}

function isLoopback(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1";
}

function authorized(req: Request, tokens: ReadonlySet<string>): boolean {
	if (tokens.size === 0) return true;
	const header = req.headers.get("authorization");
	if (!header) return false;
	const match = header.match(/^Bearer\s+(.+)$/i);
	if (!match) return false;
	return tokens.has(match[1].trim());
}

// UI files are imported with `type: "file"`, so `bun build --compile` embeds
// them and the import value is a file path. bun-types types `.html` imports
// as HTMLBundle (the default import mode), hence the cast.
const UI_FILES: Record<string, { path: string; type: string }> = {
	"/": { path: indexHtml as unknown as string, type: "text/html; charset=utf-8" },
	"/app.js": { path: appJs, type: "text/javascript; charset=utf-8" },
	"/app.css": { path: appCss, type: "text/css; charset=utf-8" },
};

function providerPayload(boot: Boot, provider: ProviderId) {
	const models = boot.providerModels.get(provider) ?? [];
	const oauthRows = boot.storage.oauth.accounts(provider);
	const routing = readRoutingConfig();
	const accounts = oauthRows.map(row => ({
		credentialId: row.credentialId,
		label: aliasFor(row),
		email: row.email ?? null,
		identityKey: row.accountId ?? null,
		// Tombstone probe is async; rows listed here come from the live pool.
		disabled: false,
	}));
	if (provider === "opencode-go") {
		for (const entry of boot.storage.credentials.list(provider)) {
			if (entry.credential.type !== "api_key") continue;
			if (accounts.some(account => account.credentialId === entry.id)) continue;
			accounts.push({ credentialId: entry.id, label: null, email: null, identityKey: null, disabled: false });
		}
		accounts.sort((left, right) => left.credentialId - right.credentialId);
	}
	const route = routing.routing?.[provider];
	return {
		id: provider,
		label: PROVIDER_LABELS[provider],
		accounts,
		routing: route ? { strategy: route.strategy ?? "off", order: route.order ?? [] } : null,
		defaultModel: defaultModelFor(provider, models),
		modelCount: models.length,
	};
}

function modelRow(provider: ProviderId, model: Model<Api>, settings: Settings) {
	return {
		id: `${provider}/${model.id}`,
		object: "model",
		owned_by: provider,
		display_name: model.name,
		api: model.api,
		context_length: model.contextWindow,
		max_output_tokens: model.maxTokens,
		reasoning: model.reasoning,
		thinking_levels: [...(model.thinking?.efforts ?? [])],
		// omp's choices for this model and the level a request that names none runs at.
		thinking: model.reasoning
			? { levels: thinkingSelectors(model), default: defaultSelector(model, settings) ?? null }
			: null,
		input_modalities: [...model.input],
	};
}

const EFFORT_LABELS: Record<Effort, string> = {
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "XHigh",
	max: "Max",
	// omp 19.7: sustained reasoning for long-running tasks; only Codex models that support it list it.
	persistent: "Persistent",
};

/**
 * Which sampling fields omp actually sends upstream for this model, so the
 * Bifrost row grants exactly those. pi-ai's `streamSimple` (`mapOptionsForApi`
 * in stream.ts) carries `topP` and `presencePenalty` but never `stopSequences`
 * or `frequencyPenalty`, so `stop` and `frequency_penalty` are never granted.
 * The per-API checks mirror the providers: anthropic.ts sends `top_p` (only with
 * thinking off), the OpenAI APIs gate on `supportsSamplingParams` /
 * `supportsPenaltyAndStopParams`. The Google APIs send both, but Gemini models
 * on Antigravity answer `presencePenalty` with 400 "Penalty is not enabled for
 * this model", so Google gets `top_p` only. Codex (`buildStreamOptions` in
 * dispatch.ts), Cursor and grok-build send none, and
 * `supportsSamplingParams: false` drops them for every API.
 */
function sampling(model: Model<Api>): { topP: boolean; presencePenalty: boolean } {
	// Cursor and grok-build models carry no compat record.
	const compat = (model.compat ?? {}) as { supportsSamplingParams?: boolean; supportsPenaltyAndStopParams?: boolean };
	const none = { topP: false, presencePenalty: false };
	if (compat.supportsSamplingParams === false) return none;
	switch (model.api) {
		case "anthropic-messages":
			return { topP: compat.supportsSamplingParams === true, presencePenalty: false };
		case "google-gemini-cli":
		case "google-generative-ai":
			return { topP: true, presencePenalty: false };
		case "openai-completions":
		case "openai-responses": {
			const allowed = compat.supportsSamplingParams === true;
			return { topP: allowed, presencePenalty: allowed && compat.supportsPenaltyAndStopParams === true };
		}
		default:
			return none;
	}
}

/**
 * One Bifrost model-parameters datasheet row (Model Settings →
 * model_parameters_url). Bifrost reads `reasoning_effort_levels` to stop
 * clamping efforts to low/medium/high, `supports_reasoning_disable` to pass
 * `none` through, and `model_parameters` to draw the Prompt Repository
 * controls; `provider` must name the Bifrost provider that fronts this proxy.
 *
 * The row is also Bifrost's parameter allowlist: with `compat.should_drop_params`
 * on, any request field the row does not grant is stripped before the proxy sees
 * it. Every omp model takes tools and `tool_choice`, so both are granted.
 * `response_format` is granted where omp can send it (`responseFormatWire` in
 * response-format.ts); `parallel_tool_calls` stays off because omp's gateway
 * drops it (`buildStreamOptions` in dispatch.ts), so granting it would only hide that.
 * Sampling fields follow `sampling()`.
 */
function bifrostRow(key: string, model: Model<Api>, settings: Settings, bifrostProvider: string) {
	const efforts = getSupportedEfforts(model);
	const fallback = defaultSelector(model, settings);
	const parameters: Record<string, unknown>[] = [
		{
			id: "temperature",
			label: "Temperature",
			helpText: "Sampling temperature between 0 and 2.",
			type: "number",
			range: { min: 0, max: 2, step: 0.01 },
		},
		{
			id: "max_tokens",
			label: "Max Tokens",
			helpText: "The maximum number of tokens that can be generated in the Result.",
			type: "number",
			range: { min: 1, max: model.maxTokens ?? 8192, step: 1 },
		},
	];
	const { topP, presencePenalty } = sampling(model);
	if (topP) {
		parameters.push({
			id: "top_p",
			label: "Top P",
			helpText: "Nucleus sampling: only tokens within this cumulative probability are considered.",
			type: "number",
			range: { min: 0, max: 1, step: 0.01 },
		});
	}
	if (presencePenalty) {
		parameters.push({
			id: "presence_penalty",
			label: "Presence Penalty",
			helpText: "Penalizes tokens that already appeared, between -2 and 2.",
			type: "number",
			range: { min: -2, max: 2, step: 0.01 },
		});
	}
	if (model.reasoning) {
		parameters.push({
			id: "reasoning_effort",
			label: "Reasoning Effort",
			helpText: `omp thinking level. Unset runs at omp's default (${fallback ?? "provider default"}). Auto lets omp's judge pick the level each user turn. Off: where the model cannot turn reasoning off, omp runs its fallback level.`,
			type: "select",
			...(fallback ? { default: fallback } : {}),
			options: [
				{ label: "Off", value: "none" },
				{ label: "Auto", value: "auto" },
				...efforts.map(effort => ({ label: EFFORT_LABELS[effort], value: effort })),
			],
		});
	}
	parameters.push({
		id: "stream",
		label: "Stream",
		helpText: "Send the response in incremental updates as it is generated.",
		type: "boolean",
	});
	return {
		mode: "chat",
		base_model: key,
		provider: bifrostProvider,
		...(model.contextWindow ? { max_input_tokens: model.contextWindow } : {}),
		...(model.maxTokens ? { max_output_tokens: model.maxTokens, max_tokens: model.maxTokens } : {}),
		supports_vision: model.input.includes("image"),
		supports_function_calling: true,
		supports_tool_choice: true,
		supports_response_schema: responseFormatWire(model.api) !== undefined,
		supports_reasoning: model.reasoning,
		...(model.reasoning ? { reasoning_effort_levels: [...efforts], supports_reasoning_disable: true } : {}),
		model_parameters: parameters,
	};
}

async function serve(): Promise<void> {
	const bind = bindTarget();
	// OMP_PROXY_NO_AUTH=1 allows a non-loopback bind with no token (for a private network only).
	const noAuth = process.env.OMP_PROXY_NO_AUTH === "1";
	if (!isLoopback(bind.hostname) && !process.env.OMP_PROXY_TOKEN && !noAuth) {
		throw new Error("Non-loopback bind needs OMP_PROXY_TOKEN set, or OMP_PROXY_NO_AUTH=1.");
	}
	const tokens = new Set<string>(process.env.OMP_PROXY_TOKEN ? [process.env.OMP_PROXY_TOKEN] : []);
	const boot = await bootProxy();
	const sessionStates = new AuthGatewaySessionStateStore();

	const server = Bun.serve({
		hostname: bind.hostname,
		port: bind.port,
		idleTimeout: 255,
		fetch: async (req): Promise<Response> => {
			const url = new URL(req.url);
			const pathname = url.pathname;
			const peer = peerOf(req);
			if (req.method === "OPTIONS") {
				return new Response(null, { status: 204, headers: corsWithOmp(req) });
			}
			try {
				if (req.method === "GET" && pathname === "/healthz") {
					return withProxyCors(json(200, { ok: true, version: VERSION }), req);
				}
				if ((pathname.startsWith("/v1/") || pathname.startsWith("/api/")) && !authorized(req, tokens)) {
					return withProxyCors(json(401, { error: "unauthorized" }), req);
				}
				if (req.method === "GET" && pathname === "/api/providers") {
					return withProxyCors(
						json(200, { providers: PROVIDERS.map(provider => providerPayload(boot, provider)) }),
						req,
					);
				}
				if (req.method === "GET" && pathname === "/v1/models") {
					const data = PROVIDERS.flatMap(provider =>
						(boot.providerModels.get(provider) ?? []).map(model => modelRow(provider, model, boot.settings)),
					);
					return withProxyCors(json(200, { object: "list", data }), req);
				}
				const providerModels = req.method === "GET" ? /^\/v1\/([^/]+)\/models$/.exec(pathname) : null;
				if (providerModels) {
					const provider = providerModels[1] as ProviderId;
					if (!PROVIDERS.includes(provider)) return withProxyCors(json(404, { error: "unknown provider" }), req);
					const data = (boot.providerModels.get(provider) ?? []).map(model =>
						modelRow(provider, model, boot.settings),
					);
					return withProxyCors(json(200, { object: "list", data }), req);
				}
				if (req.method === "GET" && pathname === "/api/bifrost/model-parameters") {
					const bifrostProvider = url.searchParams.get("provider") ?? "omp-proxy";
					const sheet: Record<string, object> = {};
					for (const provider of PROVIDERS) {
						for (const model of boot.providerModels.get(provider) ?? []) {
							const key = `${provider}/${model.id}`;
							sheet[key] = bifrostRow(key, model, boot.settings, bifrostProvider);
						}
					}
					return withProxyCors(json(200, sheet), req);
				}
				if (req.method === "GET" && pathname === "/api/requests") {
					const limit = Number(url.searchParams.get("limit") ?? "100");
					return withProxyCors(json(200, { requests: listRecords(limit) }), req);
				}
				const requestOne = req.method === "GET" ? /^\/api\/requests\/([^/]+)$/.exec(pathname) : null;
				if (requestOne) {
					const record = getRecord(decodeURIComponent(requestOne[1]));
					if (!record) return withProxyCors(json(404, { error: "unknown request" }), req);
					return withProxyCors(json(200, record), req);
				}
				if (req.method === "POST") {
					const direct = ROUTES[pathname];
					if (direct) {
						return withProxyCors(await handleChat(direct, { boot, sessionStates }, req, peer, url), req);
					}
					const scoped = /^\/v1\/([^/]+)\/(chat\/completions|responses|messages)$/.exec(pathname);
					if (scoped) {
						const provider = scoped[1] as ProviderId;
						if (!PROVIDERS.includes(provider)) {
							return withProxyCors(json(404, { error: "unknown provider" }), req);
						}
						const route = ROUTES[`/v1/${scoped[2]}`];
						return withProxyCors(
							await handleChat(route, { boot, sessionStates }, req, peer, url, provider),
							req,
						);
					}
				}
				const uiFile = req.method === "GET" ? UI_FILES[pathname] : undefined;
				if (uiFile) {
					return withProxyCors(new Response(Bun.file(uiFile.path), { headers: { "Content-Type": uiFile.type } }), req);
				}
				return withProxyCors(json(404, { error: `No route: ${req.method} ${pathname}` }), req);
			} catch (error) {
				return withProxyCors(json(500, { error: String(error) }), req);
			}
		},
	});
	console.log(`omp-proxy listening on http://${server.hostname}:${server.port}`);
}

await serve();
