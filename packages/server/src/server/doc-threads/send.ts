import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import { AgentTurnBusyError, sendPreparedPromptToAgent } from "../agent/agent-prompt.js";
import type { AgentPromptInput } from "../agent/agent-sdk-types.js";
import type { AgentStorage } from "../agent/agent-storage.js";

/** Hands an agent a message the way the user's own does: into the running turn, else as a new one. */
export interface AgentSender {
  send(input: {
    agentId: string;
    prompt: AgentPromptInput;
    messageId?: string;
  }): Promise<"steered" | "turn_started">;
  /** Resolves once the agent has nothing left to run. */
  settled(agentId: string): Promise<{ failed: boolean }>;
}

export function createAgentSender(options: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}): AgentSender {
  const { agentManager } = options;
  /** A pending permission ends a wait early, so wait on until no turn is left. */
  const settled = async (agentId: string): Promise<{ failed: boolean }> => {
    for (;;) {
      const { status, permission } = await agentManager.waitForAgentEvent(agentId);
      if (!permission) return { failed: status === "error" };
      await permissionResolved(agentManager, agentId);
    }
  };
  return {
    settled,
    async send({ agentId, prompt, messageId = randomUUID() }) {
      for (;;) {
        try {
          const { disposition } = await sendPreparedPromptToAgent({
            ...options,
            agentId,
            prompt,
            activeTurnBehavior: "steer",
            replaceRunning: false,
            runOptions: { clientMessageId: messageId },
          });
          return disposition === "steered" ? "steered" : "turn_started";
        } catch (error) {
          // The provider cannot steer: the message waits for the running turn.
          if (!(error instanceof AgentTurnBusyError)) throw error;
          await settled(agentId);
        }
      }
    },
  };
}

function permissionResolved(agentManager: AgentManager, agentId: string): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe = () => {};
    const check = () => {
      if (done || (agentManager.getAgent(agentId)?.pendingPermissions.size ?? 0) > 0) return;
      done = true;
      unsubscribe();
      resolve();
    };
    unsubscribe = agentManager.subscribe(check, { agentId, replayState: true });
    if (done) unsubscribe();
  });
}
