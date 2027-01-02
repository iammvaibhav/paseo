import { readFile } from "node:fs/promises";
import { PluginRegistriesSchema } from "@getpaseo/protocol/plugin-registry";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import {
  DEFAULT_DAEMON_LISTEN,
  getDaemonConfigPath,
  parseConfigText,
} from "./daemon-config-layout.js";
import {
  readConfigSecrets,
  readConfigSecretsAsync,
  resolveConfigSecrets,
  separateConfigSecrets,
  type ConfigSecrets,
} from "./config-secrets.js";

import { BUNDLED_FORMER_ACP_PROVIDERS } from "./agent/former-acp-providers.js";
import {
  AgentProviderRuntimeSettingsMapSchema,
  migrateProviderSettings,
  ProviderOverridesSchema,
} from "./agent/provider-launch-config.js";
import type { AgentProviderRuntimeSettingsMap } from "./agent/provider-launch-config.js";
import {
  ensurePrivateFile,
  ensurePrivateFileAsync,
  writePrivateFileAtomic,
  writePrivateFileAtomicSync,
} from "./private-files.js";
import { AgentProfileSchema, AgentSkillSelectionSchema } from "@getpaseo/protocol/agent-profile";
import { DirectoryPluginSourceSchema, PluginIdSchema } from "@getpaseo/protocol/plugin-config";
import { TerminalProfileSchema } from "@getpaseo/protocol/terminal-profile";
import {
  ComposerDefaultsSchema,
  ComposerPreferencesSchema,
} from "@getpaseo/protocol/composer-preferences";
import { parseRelayEndpointInput } from "@getpaseo/protocol/relay-endpoints";
import { DaemonPermissionSchema } from "@getpaseo/protocol/daemon-permissions";
import { PaseoServicePortAllocationSchema } from "@getpaseo/protocol/paseo-config-schema";
import { PeerConfigSchema } from "./peers/types.js";

const RelayEndpointSchema = z.string().superRefine((value, context) => {
  const parsed = parseRelayEndpointInput(value);
  if (!parsed.ok) context.addIssue({ code: "custom", message: parsed.error });
});

// config.json rejects unknown keys so a typo fails at load. The shapes it shares with the
// protocol are wire schemas there, which ignore unknown keys, so tighten them here.
const ConfigServicePortAllocationSchema = PaseoServicePortAllocationSchema.strict();
const ConfigPluginSourceSchema = z.discriminatedUnion("source", [
  DirectoryPluginSourceSchema.strict(),
]);
const ConfigAgentSkillSelectionSchema = z.discriminatedUnion("mode", [
  AgentSkillSelectionSchema.options[0].strict(),
  AgentSkillSelectionSchema.options[1].strict(),
]);

export const LogLevelSchema = z.enum(["trace", "debug", "info", "warn", "error", "fatal"]);
export const LogFormatSchema = z.enum(["pretty", "json"]);

const LogConfigSchema = z
  .object({
    // Legacy global log settings (kept for backwards compatibility).
    level: LogLevelSchema.optional(),
    format: LogFormatSchema.optional(),

    console: z
      .object({
        level: LogLevelSchema.optional(),
        format: LogFormatSchema.optional(),
      })
      .strict()
      .optional(),

    file: z
      .object({
        level: LogLevelSchema.optional(),
        path: z.string().min(1).optional(),
        rotate: z
          .object({
            maxSize: z.string().min(1).optional(),
            maxFiles: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const LocalSpeechProviderSchema = z
  .object({
    modelsDir: z.string().min(1).optional(),
  })
  .strict();

const FishProviderSchema = z
  .object({
    apiKey: z.string().trim().min(1).optional(),
    baseUrl: z.string().trim().min(1).optional(),
    model: z.string().min(1).optional(),
    voice: z.string().min(1).optional(),
    latency: z.enum(["low", "balanced", "normal"]).optional(),
    speed: z.number().optional(),
  })
  .strict();

const ProvidersSchema = z
  .object({
    local: LocalSpeechProviderSchema.optional(),
    fish: FishProviderSchema.optional(),
  })
  .strict();

const WorktreesConfigSchema = z
  .object({
    root: z.string().min(1).optional(),
    servicePorts: ConfigServicePortAllocationSchema.optional(),
  })
  .strict();

// A reference to secrets.json (config-secrets.ts) without a value reaches the daemon as it is. It
// matches no password, so the daemon starts and stays locked.
const BcryptHashSchema = z
  .string()
  .regex(/^(?:\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}|secret:\/\/\S+)$/, {
    message: "Expected a bcrypt hash",
  });

const DaemonAuthSchema = z
  .object({
    password: BcryptHashSchema.optional(),
  })
  .strict();

export const RemoteMcpClientSchema = z
  .object({
    name: z.string().min(1),
    tokenHash: BcryptHashSchema,
  })
  .strict();

export type RemoteMcpClient = z.infer<typeof RemoteMcpClientSchema>;

/** Finish-watch events a target can receive; omitted → all of them. */
export const NotifyTargetEventSchema = z.enum(["finished", "needs_permission", "interrupted"]);

/**
 * A named callback webhook. A /mcp/fleet call lists the targets it wants with
 * notifyTargets; nothing is sent to a target the call did not name.
 * signingSecret (usually an aside:// reference) signs each POST body with
 * HMAC-SHA256 into the X-Paseo-Signature-256 header. Flotilla ships the same
 * list to every host, since the agent's own host delivers its events.
 */
export const NotifyTargetSchema = z
  .object({
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    signingSecret: z.string().min(1).optional(),
    /** Which events to POST; omitted → finished, needs_permission and interrupted. */
    events: z.array(NotifyTargetEventSchema).optional(),
    /** Also POST paseo.agent.message for each assistant message the agent writes mid-turn. */
    intermediateMessages: z.boolean().optional(),
    /** Messages completed within this window share one POST. Default 2000. */
    messageBatchMs: z.number().int().min(0).max(60_000).optional(),
    /** Delays between attempts of a finish or permission event; its length + 1 is the attempt limit. */
    retryDelaysMs: z.array(z.number().int().min(0)).max(20).optional(),
  })
  .strict();

export type NotifyTargetConfig = z.infer<typeof NotifyTargetSchema>;
export type NotifyTargetEvent = z.infer<typeof NotifyTargetEventSchema>;

const SpeechProviderIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(["openai", "local", "fish"]));

const SpeechModelSchema = z.string().min(1).optional();
const OpenAiConnectionFields = {
  apiKey: z.string().trim().min(1).optional(),
  baseUrl: z.string().trim().min(1).optional(),
};

export const SpeechSttConfigSchema = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("local"),
      model: SpeechModelSchema,
      language: z.string().trim().min(1).optional(),
    })
    .strict(),
  z
    .object({
      provider: z.literal("openai"),
      ...OpenAiConnectionFields,
      model: SpeechModelSchema,
      language: z.string().trim().min(1).optional(),
      confidenceThreshold: z.number().optional(),
    })
    .strict(),
]);

export const SpeechTtsConfigSchema = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("local"),
      model: SpeechModelSchema,
      speakerId: z.number().int().optional(),
      speed: z.number().optional(),
    })
    .strict(),
  z
    .object({
      provider: z.literal("openai"),
      apiKey: OpenAiConnectionFields.apiKey.describe(
        "Optional API key for custom OpenAI-compatible servers.",
      ),
      baseUrl: OpenAiConnectionFields.baseUrl.describe(
        "Base URL of your OpenAI-compatible text-to-speech server (for example, https://your-server/v1). Must not be api.openai.com.",
      ),
      model: SpeechModelSchema,
      voice: z.string().trim().min(1).optional(),
    })
    .strict()
    .describe(
      "OpenAI-compatible text-to-speech server. OpenAI discontinued hosted /v1/audio/speech on api.openai.com (Jan 6, 2027), so a custom non-OpenAI baseUrl is required here or via OPENAI_TTS_BASE_URL / OPENAI_BASE_URL. Existing configs without baseUrl remain readable but TTS is marked unavailable until updated.",
    ),
  // Fish Audio TTS (fork). Credentials live under `providers.fish` or FISH_AUDIO_API_KEY.
  z
    .object({
      provider: z.literal("fish"),
      model: SpeechModelSchema,
      voice: z.string().trim().min(1).optional(),
      speed: z.number().optional(),
    })
    .strict(),
]);

const FeatureDictationSchema = z
  .object({
    enabled: z.boolean().optional(),
    stt: SpeechSttConfigSchema.optional(),
  })
  .strict();

const FeatureVoiceModeSchema = z
  .object({
    enabled: z.boolean().optional(),
    llm: z
      .object({
        provider: z.string().optional(),
        model: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    stt: SpeechSttConfigSchema.optional(),
    turnDetection: z
      .object({
        provider: SpeechProviderIdSchema.optional(),
      })
      .strict()
      .optional(),
    tts: SpeechTtsConfigSchema.optional(),
  })
  .strict();

// Live voice. `model` and `voice` are Gemini's, `grok` holds Grok's; without a provider it runs on
// Gemini. Grok uses the user's own Grok login, so a host only uses it when its own settings say so.
// The Gemini API key is not here: it comes from GEMINI_API_KEY or the central
// Mission Control `routingSecrets.geminiApiKey`, so this strict per-host schema stays old-daemon safe.
const FeatureLiveVoiceSchema = z
  .object({
    enabled: z.boolean().optional(),
    recordCalls: z
      .boolean()
      .optional()
      .describe(
        "Keep a log and a recording of each voice call on this host for 7 days. Default on.",
      ),
    provider: z.enum(["gemini", "grok"]).optional(),
    model: z.string().trim().min(1).optional(),
    voice: z.string().trim().min(1).optional(),
    grok: z
      .object({
        model: z.string().trim().min(1).optional(),
        voice: z.string().trim().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const FeatureWebUiSchema = z
  .object({
    enabled: z.boolean().optional(),
    distDir: z.string().min(1).optional(),
  })
  .strict();

// Optional per-host AI permission reviewer (disabled unless explicitly enabled).
const AiReviewerConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
    policy: z.string().optional(),
  })
  .strict();

// COMPAT(missionControlV3): summarizer/autopilot judgment machinery was
// removed with v3. The schemas stay accepted so pre-v3 config files keep
// parsing; nothing reads them anymore.
const MissionControlSummarizerConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    baseUrl: z.string().nullable().default(null),
    apiKey: z.string().nullable().default(null),
    model: z.string().default("extract"),
    minNewItems: z.number().int().positive().default(12),
    debounceSeconds: z.number().int().positive().default(30),
    backend: z.enum(["gateway", "omp"]).default("gateway"),
  })
  .strict();

// COMPAT(missionControlV3): same COMPAT treatment as the summarizer schema —
// accepted for old configs, unused by v3 code.
const MissionControlAutopilotConfigSchema = z
  .object({
    mode: z.enum(["off", "observe", "act"]).default("off"),
    model: z.string().nullable().optional(),
    scope: z.enum(["commander-spawned", "all"]).default("commander-spawned"),
    maxNudgesPerAgent: z.number().int().positive().default(2),
  })
  .strict();

// COMPAT(missionControlV3): summarizer/autopilot keys above are accepted for
// old configs only; v3 code does not read them. Absent config = feature on
// with defaults.
const MissionControlConfigSchema = z
  .object({
    retentionDays: z.number().int().positive().default(30),
    // Zod 3 `.default()` requires the object's *output* type; all fields defaulted
    // makes that output all-required, so `{}` is not assignable. `.optional()` keeps
    // field-level defaults (partial configs normalize); the central config store
    // applies its own defaults when the whole section is absent.
    summarizer: MissionControlSummarizerConfigSchema.optional(),
    autopilot: MissionControlAutopilotConfigSchema.optional(),
    // COMPAT(selfReport): the daemon no longer injects a self-report paragraph (the
    // daemon append prompt carries the report_status guidance), so this is ignored.
    // Kept so existing configs still parse; remove after 2027-02-01.
    selfReport: z
      .object({
        enabled: z.boolean().default(true),
      })
      .strict()
      .optional(),
    // Identity: naming theme for the daemon naming service; "mixed" default lives
    // server-side (mission-control/naming.ts).
    naming: z
      .object({
        theme: z
          .enum(["mixed", "indian", "cartoon", "scientists", "astronauts", "mythology", "nature"])
          .optional(),
      })
      .strict()
      .optional(),
    // Commander dispatch: preferred host when the Commander routes work. Null
    // (default) means the Commander decides from the fleet map.
    defaultHost: z.string().nullable().optional(),
    // v3 per-host keys: this machine's own fleet-map alias + feature switch.
    // Fleet aliases assemble from each host's own declaration — never from a
    // commander-host hardcoded list.
    hostAlias: z.string().optional(),
    enabled: z.boolean().optional(),
    // Per-host glyph identity (host settings): custom initials (1–2 chars,
    // emoji allowed) + an identity-color name from the app's palette. Null
    // clears a previous override. The app owns the palette and validates on
    // read; this schema only persists it.
    hostGlyph: z
      .object({
        initials: z.string().max(4).optional(),
        color: z.string().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // Friendly aliases for peer host names ("blrofc3": "work server"), used by
    // placement routing to match host names in a prompt.
    hostAliases: z.record(z.string(), z.string()).optional(),
    // Read by nothing since the built-in Commander was removed; kept so stored configs parse.
    commanderInstructions: z.string().optional(),
  })
  .strict();

const StructuredGenerationProviderConfigSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
  })
  .strict();

const AgentMetadataGenerationSchema = z
  .object({
    providers: z.array(StructuredGenerationProviderConfigSchema).optional(),
    instructions: z.string().optional(),
  })
  .strict();

const BUILTIN_PROVIDER_IDS = ["claude", "codex", "copilot", "opencode", "pi", "omp"] as const;

function isLegacyProviderEntry(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const command = (value as Record<string, unknown>).command;
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    return false;
  }

  return typeof (command as Record<string, unknown>).mode === "string";
}

function normalizeAgentProviders(value: unknown): unknown {
  if (!isConfigRecord(value)) return value;

  const rawProviders: Record<string, unknown> = { ...value };
  for (const { id: providerId, defaultCommand } of BUNDLED_FORMER_ACP_PROVIDERS) {
    const entry = configRecord(rawProviders[providerId]);
    if (entry?.extends !== "acp") continue;
    const { extends: _base, description: _description, command, ...overrides } = entry;
    const usesDefaultCommand =
      Array.isArray(command) &&
      command.length === defaultCommand.length &&
      command.every((arg, index) => arg === defaultCommand[index]);
    rawProviders[providerId] = {
      ...overrides,
      ...(command !== undefined && !usesDefaultCommand ? { command } : {}),
    };
  }

  const hasLegacyEntries = Object.values(rawProviders).some((entry) =>
    isLegacyProviderEntry(entry),
  );
  if (!hasLegacyEntries) {
    return rawProviders;
  }

  const legacyEntries: Record<string, unknown> = {};
  const normalizedEntries: Record<string, unknown> = {};

  for (const [providerId, providerValue] of Object.entries(rawProviders)) {
    if (isLegacyProviderEntry(providerValue)) {
      legacyEntries[providerId] = providerValue;
      continue;
    }
    normalizedEntries[providerId] = providerValue;
  }

  const parsedLegacyEntries = AgentProviderRuntimeSettingsMapSchema.safeParse(legacyEntries);
  if (!parsedLegacyEntries.success) {
    return rawProviders;
  }

  return {
    ...normalizedEntries,
    ...migrateProviderSettings(parsedLegacyEntries.data, [...BUILTIN_PROVIDER_IDS]),
  };
}

export const DaemonMcpServerAuthConfigSchema = z
  .object({
    bearerTokens: z
      .boolean()
      .optional()
      .describe(
        "Accept Bearer tokens created in Paseo. Defaults to true. When this and oauth are both false, /mcp accepts requests without a token and grants them defaultPermissions.",
      ),
    oauth: z
      .boolean()
      .optional()
      .describe(
        "Accept OAuth 2.1 sign-ins, each approved by the owner from a connected device. Defaults to false.",
      ),
    defaultPermissions: z
      .array(DaemonPermissionSchema)
      .optional()
      .describe(
        "Permissions granted to every request while bearerTokens and oauth are both false.",
      ),
  })
  .strict();

export const DaemonMcpServerConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .optional()
      .describe("Serve Paseo tools to outside MCP clients at /mcp. Defaults to false."),
    tunnelProviderId: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        "Tunnel provider that adds a public HTTPS URL for the MCP Server. Requires auth.bearerTokens or auth.oauth to stay true. null means none.",
      ),
    publicUrl: z
      .url()
      .nullable()
      .optional()
      .describe(
        "Your own URL for a reverse proxy or domain in front of the daemon. null means none.",
      ),
    auth: DaemonMcpServerAuthConfigSchema.optional().describe(
      "Authentication settings for the MCP Server.",
    ),
  })
  .strict();

export type DaemonMcpServerAuthConfig = z.infer<typeof DaemonMcpServerAuthConfigSchema>;
export type DaemonMcpServerConfig = z.infer<typeof DaemonMcpServerConfigSchema>;

export const PersistedConfigSchema = z
  .object({
    $schema: z.string().optional(),

    // v1 schema marker
    version: z.literal(1).optional(),

    // v1 config layout
    daemon: z
      .object({
        listen: z.string().optional(),
        hostnames: z.union([z.literal(true), z.array(z.string())]).optional(),
        allowedHosts: z.union([z.literal(true), z.array(z.string())]).optional(),
        trustedProxies: z
          .union([z.literal(true), z.array(z.string())])
          .optional()
          .describe(
            'Express trusted proxy setting for X-Forwarded-* headers. Defaults to ["loopback"]. Use true only when the final trusted proxy overwrites client-supplied forwarded headers.',
          ),
        // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
        mcp: z
          .object({
            enabled: z.boolean().optional(),
            injectIntoAgents: z.boolean().optional(),
            remoteClients: z.array(RemoteMcpClientSchema).optional(),
            notifyTargets: z.array(NotifyTargetSchema).optional(),
          })
          .passthrough()
          .optional(),
        tools: z
          .object({
            enabled: z.boolean().optional(),
            groups: z
              .object({
                orchestration: z.boolean().optional(),
                schedules: z.boolean().optional(),
                changeRequests: z.boolean().optional(),
                browser: z.boolean().optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        usage: z.object({ enabled: z.boolean().optional() }).optional(),
        // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
        browserTools: z
          .object({
            enabled: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
        git: z
          .object({
            maxProcessesPerSecond: z.number().int().positive().optional(),
            maxProcessConcurrency: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
        autoArchiveAfterMerge: z.boolean().optional(),
        // Close idle OMP processes after this many seconds; 0 turns the sweep off.
        ompIdleCloseAfterSeconds: z.number().int().min(0).optional(),
        // macOS: keep the host awake while agents run ("off" | "idle" | "lid-closed").
        keepAwakeWhileAgentsRun: z.enum(["off", "idle", "lid-closed"]).optional(),
        // Minutes to keep holding after the last agent stops (default 5).
        keepAwakeReleaseGraceMinutes: z.number().int().min(0).optional(),
        // "lid-closed" on battery: release SleepDisabled at or below this charge (default 10).
        keepAwakeBatteryFloorPercent: z.number().int().min(1).max(99).optional(),
        // COMPAT(terminalAgentHooksRemoved): removed in favor of native OSC 7501, remove after 2027-06-01.
        // Parsed and ignored so existing config.json files do not fail strict validation on boot.
        enableTerminalAgentHooks: z
          .boolean()
          .optional()
          .describe(
            "Deprecated and ignored. Terminal agent status is now reported natively via OSC 7501.",
          ),
        appendSystemPrompt: z.string().optional(),
        defaultSystemPrompt: z.boolean().optional(),
        terminalProfiles: z.array(TerminalProfileSchema).optional(),
        agentProfiles: z.array(AgentProfileSchema).optional(),
        visibleModels: z.array(z.string()).optional(),
        composerPreferences: ComposerPreferencesSchema.optional(),
        composerDefaults: ComposerDefaultsSchema.optional(),
        cors: z
          .object({
            allowedOrigins: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
        relay: z
          .object({
            enabled: z.boolean().optional(),
            requireProtectedSecurity: z
              .boolean()
              .optional()
              .describe(
                "Admit only relay clients that negotiate protected endpoint security (replay protection). Defaults to true; set to false to allow legacy relay clients.",
              ),
            endpoint: RelayEndpointSchema.optional(),
            publicEndpoint: RelayEndpointSchema.optional(),
            useTls: z.boolean().optional(),
            publicUseTls: z.boolean().optional(),
          })
          .strict()
          .optional(),
        // COMPAT(serviceProxyRemoved): added in v0.19.0, remove after 2027-06-01.
        // Parsed and ignored so existing config.json files do not fail strict validation on boot.
        serviceProxy: z
          .object({
            enabled: z
              .boolean()
              .optional()
              .describe("Deprecated and ignored. Removed in favor of tunnel providers."),
            listen: z
              .string()
              .optional()
              .describe("Deprecated and ignored. Removed in favor of tunnel providers."),
            publicBaseUrl: z
              .url()
              .optional()
              .describe("Deprecated and ignored. Removed in favor of tunnel providers."),
          })
          .strict()
          .optional()
          .describe(
            "Deprecated and ignored. Removed in favor of tunnel providers such as Cloudflare Tunnel and Tailscale Funnel.",
          ),
        auth: DaemonAuthSchema.optional(),
        mcpServer: DaemonMcpServerConfigSchema.optional().describe(
          "MCP Server: Paseo's tools over HTTP at /mcp for clients outside Paseo.",
        ),
      })
      .strict()
      .transform(({ allowedHosts, ...daemon }) => {
        const hostnames = daemon.hostnames ?? allowedHosts;
        return hostnames === undefined ? daemon : { ...daemon, hostnames };
      })
      .optional(),

    app: z
      .object({
        baseUrl: z.string().optional(),
      })
      .strict()
      .optional(),

    providers: ProvidersSchema.optional(),
    pluginRegistries: PluginRegistriesSchema.optional(),
    pluginsEnabled: z.boolean().optional(),
    plugins: z.record(PluginIdSchema, ConfigPluginSourceSchema).optional(),
    worktrees: WorktreesConfigSchema.optional(),
    agents: z
      .object({
        providers: z.preprocess(normalizeAgentProviders, ProviderOverridesSchema).optional(),
        idleRuntimeCleanup: z.boolean().optional(),
        resumeOnStartup: z.boolean().optional(),
        resumePrompt: z.string().optional(),
        catalogRefreshTimeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
        metadataGeneration: AgentMetadataGenerationSchema.optional(),
        skills: z
          .object({ selection: ConfigAgentSkillSelectionSchema.optional() })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    peers: z.array(PeerConfigSchema).optional(),
    features: z
      .object({
        dictation: FeatureDictationSchema.optional(),
        voiceMode: FeatureVoiceModeSchema.optional(),
        liveVoice: FeatureLiveVoiceSchema.optional(),
        webUi: FeatureWebUiSchema.optional(),
      })
      .strict()
      .optional(),

    missionControl: MissionControlConfigSchema.optional(),
    aiReviewer: AiReviewerConfigSchema.optional(),
    // fleet-memory: the one fleet memory (search over turns, runs, tickets, notes).
    // Absent → memory tools report "not configured" and nothing is pushed.
    memory: z
      .object({
        url: z.string().trim().url(),
      })
      .strict()
      .optional(),

    // Automations: Linear API key fallback + default poll cadence. Strict
    // schema keeps unknown keys out; an older daemon never sees this file
    // section because only the new daemon writes it.
    automations: z
      .object({
        linearApiKey: z.string().trim().min(1).optional(),
        defaultPollIntervalSec: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),

    log: LogConfigSchema.optional(),
  })
  .strict();

type PersistedConfigSchemaOutput = z.infer<typeof PersistedConfigSchema>;

export type PersistedConfig = Omit<PersistedConfigSchemaOutput, "agents"> & {
  agents?: Omit<NonNullable<PersistedConfigSchemaOutput["agents"]>, "providers"> & {
    providers?: AgentProviderRuntimeSettingsMap;
  };
};

const DEFAULT_PERSISTED_CONFIG = PersistedConfigSchema.parse({
  version: 1,
  daemon: {
    listen: DEFAULT_DAEMON_LISTEN,
    cors: {
      allowedOrigins: ["https://app.paseo.sh"],
    },
    relay: {
      enabled: false,
    },
  },
  app: {
    baseUrl: "https://app.paseo.sh",
  },
}) as PersistedConfig;

interface LoggerLike {
  child(bindings: Record<string, unknown>): LoggerLike;
  info(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

function getConfigPath(paseoHome: string): string {
  return getDaemonConfigPath(paseoHome);
}

function getLogger(logger: LoggerLike | undefined): LoggerLike | undefined {
  return logger?.child({ module: "config" });
}

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configRecord(value: unknown): Record<string, unknown> | undefined {
  return isConfigRecord(value) ? value : undefined;
}

// COMPAT(speechProviderConfig): added in v0.12.0, remove after 2027-04-26.
// Fold shared credentials once at the file boundary; consumers see only the strict
// per-site shape. Never include credential values in diagnostics.
function normalizeSpeechProviderConfig(parsed: unknown, logger?: LoggerLike): unknown {
  if (!isConfigRecord(parsed)) return parsed;
  const root = structuredClone(parsed);
  const providers = configRecord(root.providers);
  const legacy = configRecord(providers?.openai);
  const features = configRecord(root.features);
  const foldedKeys = new Set<string>();
  for (const [feature, kind] of [
    ["dictation", "stt"],
    ["voiceMode", "stt"],
    ["voiceMode", "tts"],
  ] as const) {
    const site = configRecord(configRecord(features?.[feature])?.[kind]);
    if (site) normalizeSpeechSite(site, kind, legacy, foldedKeys);
  }
  if (legacy) warnDiscardedSpeechKeys(legacy, foldedKeys, logger);
  if (providers) {
    delete providers.openai;
    const local = configRecord(providers.local);
    if (local) delete local.autoDownload;
  }
  return root;
}

function normalizeSpeechSite(
  site: Record<string, unknown>,
  kind: "stt" | "tts",
  legacy: Record<string, unknown> | undefined,
  foldedKeys: Set<string>,
) {
  site.provider =
    typeof site.provider === "string"
      ? site.provider.trim().toLowerCase()
      : (site.provider ?? "local");
  if (kind === "stt" && site.provider === "local") {
    delete site.confidenceThreshold;
  }
  if (kind === "tts") {
    if (site.provider === "local") delete site.voice;
    if (site.provider === "openai") {
      delete site.speakerId;
      delete site.speed;
    }
    if (site.provider === "fish") delete site.speakerId;
  }
  if (site.provider !== "openai" || !legacy) return;
  const endpoint = configRecord(legacy[kind]);
  for (const field of ["apiKey", "baseUrl"] as const) {
    if (site[field] !== undefined) continue;
    if (endpoint?.[field] !== undefined) {
      site[field] = endpoint[field];
      foldedKeys.add(`providers.openai.${kind}.${field}`);
    } else if (legacy[field] !== undefined) {
      site[field] = legacy[field];
      foldedKeys.add(`providers.openai.${field}`);
    }
  }
}

function warnDiscardedSpeechKeys(
  legacy: Record<string, unknown>,
  foldedKeys: Set<string>,
  logger?: LoggerLike,
) {
  const keys = [
    ["providers.openai.apiKey", legacy.apiKey],
    ...["stt", "tts"].map((kind) => [
      `providers.openai.${kind}.apiKey`,
      configRecord(legacy[kind])?.apiKey,
    ]),
  ] as const;
  for (const [keyPath, key] of keys) {
    if (key && typeof keyPath === "string" && !foldedKeys.has(keyPath)) {
      const message = `Dropped ${keyPath}: no use site in config.json selects OpenAI; re-enter it when selecting OpenAI.`;
      if (logger?.warn) logger.warn(message);
      else console.warn(message);
    }
  }
}

export function loadPersistedConfig(paseoHome: string, logger?: LoggerLike): PersistedConfig {
  const log = getLogger(logger);
  const configPath = getConfigPath(paseoHome);

  if (!existsSync(configPath)) {
    try {
      writePrivateFileAtomicSync(
        configPath,
        JSON.stringify(DEFAULT_PERSISTED_CONFIG, null, 2) + "\n",
      );
      log?.info(`Initialized config file at ${configPath}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`[Config] Failed to initialize ${configPath}: ${message}`, { cause: err });
    }
  }

  let raw: string;
  try {
    ensurePrivateFile(configPath);
    raw = readFileSync(configPath, "utf-8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[Config] Failed to read ${configPath}: ${message}`, {
      cause: err,
    });
  }

  const config = parsePersistedConfigFile(configPath, raw, log, readConfigSecrets(paseoHome));
  log?.info(`Loaded from ${configPath}`);
  return config;
}

/** Runtime config IO. Startup and offline CLI consumers retain their synchronous entry points. */
export async function loadPersistedConfigAsync(
  paseoHome: string,
  logger?: LoggerLike,
): Promise<PersistedConfig> {
  const log = getLogger(logger);
  const configPath = getConfigPath(paseoHome);
  let raw: string;
  await ensurePrivateFileAsync(configPath);
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `[Config] Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    try {
      raw = JSON.stringify(DEFAULT_PERSISTED_CONFIG, null, 2) + "\n";
      await writePrivateFileAtomic(configPath, raw);
      log?.info(`Initialized config file at ${configPath}`);
    } catch (initializationError) {
      throw new Error(
        `[Config] Failed to initialize ${configPath}: ${initializationError instanceof Error ? initializationError.message : String(initializationError)}`,
        { cause: initializationError },
      );
    }
  }
  const secrets = await readConfigSecretsAsync(paseoHome);
  const config = parsePersistedConfigFile(configPath, raw, log, secrets);
  log?.info(`Loaded from ${configPath}`);
  return config;
}

/** Observe the file without initializing a home, identity, or default configuration. */
export function readPersistedConfig(
  paseoHome: string,
  options: { defaultsIfMissing?: boolean; keepSecretReferences?: boolean } = {},
): PersistedConfig {
  const configPath = getConfigPath(paseoHome);
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return options.defaultsIfMissing ? structuredClone(DEFAULT_PERSISTED_CONFIG) : {};
    throw error;
  }
  const secrets = options.keepSecretReferences ? undefined : readConfigSecrets(paseoHome);
  return parsePersistedConfigFile(configPath, raw, undefined, secrets);
}

/** Without `secrets`, references to secrets.json stay in the result. */
export function parsePersistedConfigFile(
  configPath: string,
  raw: string,
  logger?: LoggerLike,
  secrets?: ConfigSecrets,
): PersistedConfig {
  let parsed: unknown;
  try {
    parsed = parseConfigText(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[Config] Invalid JSON in ${configPath}: ${message}`, {
      cause: err,
    });
  }

  if (secrets) parsed = resolveSecrets(configPath, parsed, secrets, logger);

  const result = PersistedConfigSchema.safeParse(normalizeSpeechProviderConfig(parsed, logger));
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`[Config] Invalid config in ${configPath}:\n${issues}`);
  }
  return result.data as PersistedConfig;
}

function resolveSecrets(
  configPath: string,
  parsed: unknown,
  secrets: ConfigSecrets,
  logger?: LoggerLike,
): unknown {
  return resolveConfigSecrets(parsed, secrets, (field, name) => {
    const reason = secrets.error ?? `secrets.json has no "${name}"`;
    const message = `[Config] ${field} in ${configPath} has no value: ${reason}`;
    if (logger?.error) logger.error(message);
    else console.error(message);
  });
}

function configPathParts(field: string): string[] {
  const parts = field.split(".");
  let schema: z.ZodType = PersistedConfigSchema;
  for (const part of parts) {
    if (!part || ["__proto__", "prototype", "constructor"].includes(part)) {
      throw new Error(`Invalid configuration path: ${field}`);
    }
    while (
      schema instanceof z.ZodOptional ||
      schema instanceof z.ZodDefault ||
      schema instanceof z.ZodPipe
    )
      schema = (schema instanceof z.ZodPipe ? schema.in : schema.unwrap()) as z.ZodType;
    if (schema instanceof z.ZodUnion) {
      const variant = schema.options.find(
        (option) => option instanceof z.ZodObject && Object.hasOwn(option.shape, part),
      );
      if (variant instanceof z.ZodObject) schema = variant;
    }
    if (!(schema instanceof z.ZodObject) || !Object.hasOwn(schema.shape, part)) {
      throw new Error(
        `Unknown configuration path: ${field}. Replace its containing object with JSON for dynamic keys.`,
      );
    }
    schema = schema.shape[part];
  }
  return parts;
}

export function getPersistedConfigValue(config: PersistedConfig, field: string): unknown {
  return configPathParts(field).reduce<unknown>(
    (value, part) =>
      value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined,
    config,
  );
}

export function editPersistedConfig(
  paseoHome: string,
  field: string,
  edit: { value: unknown } | { unset: true },
): PersistedConfig {
  const parts = configPathParts(field);
  if (field === "daemon.auth" || field.startsWith("daemon.auth.")) {
    throw new Error("Use daemon set-password to change the daemon password.");
  }
  const config = readPersistedConfig(paseoHome, { defaultsIfMissing: true });
  let object = config as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) {
    object[part] ??= {};
    object = object[part] as Record<string, unknown>;
  }
  const key = parts.at(-1)!;
  if (field === "daemon") {
    const previousAuth = config.daemon?.auth;
    const nextAuth =
      "value" in edit && edit.value && typeof edit.value === "object"
        ? (edit.value as Record<string, unknown>).auth
        : undefined;
    if (JSON.stringify(previousAuth) !== JSON.stringify(nextAuth))
      throw new Error("Use daemon set-password to change the daemon password.");
  }
  if ("unset" in edit) delete object[key];
  else object[key] = edit.value;
  savePersistedConfig(paseoHome, config);
  return config;
}

export function savePersistedConfig(
  paseoHome: string,
  config: PersistedConfig,
  logger?: LoggerLike,
): void {
  const log = getLogger(logger);
  const configPath = getConfigPath(paseoHome);

  const next = validatePersistedConfig(config);

  try {
    const diskText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const secrets = readConfigSecrets(paseoHome);
    const { writes } = separateConfigSecrets({ paseoHome, next, diskText, secrets });
    for (const [filePath, data] of writes) writePrivateFileAtomicSync(filePath, data);
    log?.info(`Saved to ${configPath}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[Config] Failed to write ${configPath}: ${message}`, {
      cause: err,
    });
  }
}

function validatePersistedConfig(config: PersistedConfig): unknown {
  const result = PersistedConfigSchema.safeParse(config);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`[Config] Invalid config to save:\n${issues}`);
  }

  return result.data;
}

export async function savePersistedConfigAsync(
  paseoHome: string,
  config: PersistedConfig,
  logger?: LoggerLike,
): Promise<void> {
  const configPath = getConfigPath(paseoHome);
  const next = validatePersistedConfig(config);
  try {
    const diskText = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const secrets = await readConfigSecretsAsync(paseoHome);
    const { writes } = separateConfigSecrets({ paseoHome, next, diskText, secrets });
    for (const [filePath, data] of writes) await writePrivateFileAtomic(filePath, data);
    getLogger(logger)?.info(`Saved to ${configPath}`);
  } catch (error) {
    throw new Error(
      `[Config] Failed to write ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
