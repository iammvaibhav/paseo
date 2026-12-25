import { setTimeout as sleep } from "node:timers/promises";
import type pino from "pino";
import type { AgentManager } from "../../../agent/agent-manager.js";
import { ensureAgentLoaded } from "../../../agent/agent-loading.js";
import type { AgentMessageDelivery } from "../../../agent/agent-messages/delivery.js";
import {
  AgentTurnBusyError,
  sendPromptToAgent,
  sendWhenIdle,
  steerMissedTurn,
  type SendDirectPromptParams,
} from "../../../agent/agent-prompt.js";
import type { AgentStorage } from "../../../agent/agent-storage.js";
import { resolveVaultSecret, type ResolveSecret } from "../../../secrets/vault-secret.js";
import { RELAY_REPLY_TIMEOUT_MS, type RelayDelivery } from "./agent-relay.js";
import type { LiveVoiceConfig } from "./config.js";
import type { PageReader } from "./context.js";
import { readGrokAccessToken } from "./grok-login.js";
import type { LiveVoiceDeps } from "./session.js";
import { recordGrokVoiceCall } from "./voice-usage.js";

export { LiveVoiceSession, type LiveVoiceDeps } from "./session.js";
export {
  createLiveVoiceConfigSource,
  resolveLiveVoiceConfig,
  MISSING_LIVE_VOICE_KEY_MESSAGE,
  type LiveVoiceConfig,
} from "./config.js";

/** What VoiceSessions needs from the session to run live voice; the socket supplies emit/onEnded. */
export type LiveVoiceHostDeps = Omit<LiveVoiceDeps, "emit" | "onEnded" | "askScreen">;

const IDLE_POLL_MS = 500;

async function waitUntilIdle(
  agentManager: AgentManager,
  agentId: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (agentManager.hasInFlightRun(agentId)) {
    if (Date.now() >= deadline) return false;
    await sleep(IDLE_POLL_MS);
  }
  return true;
}

/**
 * Delivers a voice relay the way a steer does, without ever cancelling the agent's turn: a busy
 * agent that can steer takes it into its running turn, any other busy agent gets it once that
 * turn ends, and an idle agent runs it. Every path reaches AgentManager's run start or steer
 * admission, which attach the pending voice conversation. (The OMP `/steer` out-of-band path
 * that dispatchLocalPromptMode prefers bypasses both, so it is not used here.)
 */
async function dispatchVoicePrompt(
  send: Omit<SendDirectPromptParams, "idleOnly">,
): Promise<RelayDelivery> {
  const { agentManager, agentId, prompt, messageId } = send;
  if (agentManager.hasInFlightRun(agentId) && agentManager.canSteer(agentId)) {
    const steered = await agentManager
      .steerAgentRun(agentId, prompt, messageId ? { clientMessageId: messageId } : undefined)
      .catch(steerMissedTurn);
    if (steered.status === "accepted") return "steered";
  }
  if (!agentManager.hasInFlightRun(agentId)) {
    try {
      await sendPromptToAgent({ ...send, idleOnly: true });
      return "started";
    } catch (error) {
      if (!(error instanceof AgentTurnBusyError)) throw error;
    }
  }
  sendWhenIdle({
    ...send,
    waitForIdle: () => waitUntilIdle(agentManager, agentId, RELAY_REPLY_TIMEOUT_MS),
  });
  return "queued";
}

/** Wires the engine to the real agent manager, storage and message delivery. */
export function createLiveVoiceHostDeps(input: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentMessages: AgentMessageDelivery;
  pages: PageReader | null;
  logger: pino.Logger;
  paseoHome: string;
  getConfig: () => LiveVoiceConfig;
  resolveSecret?: ResolveSecret;
}): LiveVoiceHostDeps {
  const { agentManager, agentStorage, agentMessages, logger } = input;
  return {
    agentManager,
    pages: input.pages,
    loadAgent: (agentId) => ensureAgentLoaded(agentId, { agentManager, agentStorage, logger }),
    dispatchPrompt: ({ agentId, prompt, messageId }) =>
      dispatchVoicePrompt({
        agentManager,
        agentStorage,
        agentMessages,
        agentId,
        prompt,
        messageId,
        runOptions: { turnOrigin: "prompt" },
        logger,
      }),
    logger,
    getConfig: input.getConfig,
    resolveSecret: input.resolveSecret ?? resolveVaultSecret,
    readGrokToken: () => readGrokAccessToken(),
    recordGrokCall: (seconds) => recordGrokVoiceCall(input.paseoHome, seconds),
  };
}
