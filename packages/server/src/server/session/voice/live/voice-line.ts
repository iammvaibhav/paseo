import type { ResolveSecret } from "../../../secrets/vault-secret.js";
import { type LiveVoiceConfig, MISSING_LIVE_VOICE_KEY_MESSAGE } from "./config.js";
import { GeminiLiveConnection } from "./gemini-connection.js";
import { scrubSecrets } from "./gemini-protocol.js";
import { GrokLiveConnection } from "./grok-connection.js";
import type {
  VoiceCloseInfo,
  VoiceModelConnection,
  VoiceModelEvent,
  VoiceModelSetup,
  VoiceProviderId,
} from "./voice-model.js";
import { defaultLiveSocketFactory, type LiveSocketFactory } from "./voice-socket.js";

export interface VoiceLineDeps {
  config: LiveVoiceConfig;
  resolveSecret: ResolveSecret;
  /** The access token of the user's Grok login, read anew for each connection. */
  readGrokToken: () => Promise<string>;
  socketFactory?: LiveSocketFactory;
  setupTimeoutMs?: number;
}

/**
 * Which voice model a call runs on: the one the settings name, or Gemini once Grok could not be
 * used. A call never goes back to Grok on its own: xAI turned it down for a reason.
 */
export class VoiceLine {
  private providerValue: VoiceProviderId;
  private grokMs = 0;
  private grokSince: number | null = null;

  constructor(private readonly deps: VoiceLineDeps) {
    this.providerValue = deps.config.provider;
  }

  get provider(): VoiceProviderId {
    return this.providerValue;
  }

  /** Opens a connection to the current provider. Errors never carry a key or a token. */
  async connect(
    setup: Omit<VoiceModelSetup, "model" | "voice">,
    handlers: {
      onEvent: (event: VoiceModelEvent) => void;
      onClose: (info: VoiceCloseInfo) => void;
    },
  ): Promise<VoiceModelConnection> {
    const { config } = this.deps;
    const shared = {
      ...handlers,
      factory: this.deps.socketFactory ?? defaultLiveSocketFactory,
      timeoutMs: this.deps.setupTimeoutMs,
    };
    this.stopClock();
    if (this.providerValue === "grok") {
      const connection = await GrokLiveConnection.open({
        ...shared,
        token: await this.deps.readGrokToken(),
        setup: { ...setup, ...config.grok },
      });
      this.grokSince = Date.now();
      return connection;
    }
    const { model, voice } = config;
    const apiKey = await this.geminiKey();
    return GeminiLiveConnection.open({ ...shared, apiKey, setup: { ...setup, model, voice } });
  }

  /** Gemini takes over for the rest of the call. False when it cannot, or already has. */
  fallBack(): boolean {
    if (this.providerValue !== "grok" || !this.deps.config.apiKey) return false;
    this.stopClock();
    this.providerValue = "gemini";
    return true;
  }

  /** How long this call was connected to Grok, in seconds. */
  grokSeconds(): number {
    const running = this.grokSince === null ? 0 : Date.now() - this.grokSince;
    return (this.grokMs + running) / 1000;
  }

  private stopClock(): void {
    if (this.grokSince !== null) this.grokMs += Date.now() - this.grokSince;
    this.grokSince = null;
  }

  private async geminiKey(): Promise<string> {
    let key: string | undefined;
    try {
      key = await this.deps.resolveSecret(this.deps.config.apiKey ?? undefined);
    } catch (error) {
      const reason = scrubSecrets(error instanceof Error ? error.message : String(error));
      throw new Error(`Could not read the Gemini API key: ${reason}`, { cause: error });
    }
    if (!key) throw new Error(MISSING_LIVE_VOICE_KEY_MESSAGE);
    return key;
  }
}
