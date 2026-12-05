import { promises as fs } from "node:fs";
import { join } from "node:path";
import { loadPersistedConfigAsync, type PersistedConfig } from "../../../persisted-config.js";

export const DEFAULT_LIVE_VOICE_MODEL = "gemini-4-live";
export const DEFAULT_LIVE_VOICE_VOICE = "Puck";

export const MISSING_LIVE_VOICE_KEY_MESSAGE =
  "Live voice needs a Gemini API key: set GEMINI_API_KEY or routingSecrets.geminiApiKey in Mission Control settings";

export interface LiveVoiceConfig {
  /** A key is available and live voice is not switched off. */
  enabled: boolean;
  /** Raw key or `aside://` vault reference; resolve with the vault resolver before use. Never log. */
  apiKey: string | null;
  model: string;
  voice: string;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === "") return undefined;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function nonEmpty(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * The key comes from `GEMINI_API_KEY`, else the central Mission Control `routingSecrets.geminiApiKey`.
 * Per-host `features.liveVoice` only overrides the switch, model and voice.
 */
export function resolveLiveVoiceConfig(input: {
  env: NodeJS.ProcessEnv;
  persisted: Pick<PersistedConfig, "features">;
  centralApiKey?: string | undefined;
}): LiveVoiceConfig {
  const { env, persisted } = input;
  const feature = persisted.features?.liveVoice;
  const apiKey = nonEmpty(env.GEMINI_API_KEY) ?? nonEmpty(input.centralApiKey) ?? null;
  const switchedOff = (parseBooleanEnv(env.PASEO_LIVE_VOICE_ENABLED) ?? feature?.enabled) === false;
  return {
    enabled: apiKey !== null && !switchedOff,
    apiKey,
    model: nonEmpty(feature?.model) ?? DEFAULT_LIVE_VOICE_MODEL,
    voice: nonEmpty(feature?.voice) ?? DEFAULT_LIVE_VOICE_VOICE,
  };
}

const REFRESH_INTERVAL_MS = 2_000;

/**
 * A getter that picks up `~/.paseo/config.json` edits (so `paseo daemon reload` and manual edits
 * apply at the next session start) and reads the central key on every call. The file is checked
 * in the background, at most every couple of seconds, so a call never blocks on disk.
 */
export function createLiveVoiceConfigSource(options: {
  paseoHome: string;
  getCentralApiKey: () => string | undefined;
  env?: NodeJS.ProcessEnv;
}): () => LiveVoiceConfig {
  const configPath = join(options.paseoHome, "config.json");
  let persisted: Pick<PersistedConfig, "features"> = {};
  let stamp = "";
  let lastCheck = 0;
  let checking = false;

  const refresh = async (): Promise<void> => {
    try {
      const stat = await fs.stat(configPath);
      const next = `${stat.mtimeMs}:${stat.size}`;
      if (next === stamp) return;
      persisted = await loadPersistedConfigAsync(options.paseoHome);
      stamp = next;
    } catch {
      // Keep the last good settings; an unreadable file never turns live voice off or on.
    }
  };
  const refreshIfDue = () => {
    const now = Date.now();
    if (checking || now - lastCheck < REFRESH_INTERVAL_MS) return;
    lastCheck = now;
    checking = true;
    void refresh().finally(() => {
      checking = false;
    });
  };

  return () => {
    refreshIfDue();
    return resolveLiveVoiceConfig({
      env: options.env ?? process.env,
      persisted,
      centralApiKey: options.getCentralApiKey(),
    });
  };
}
