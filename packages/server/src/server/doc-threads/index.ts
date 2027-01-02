import path from "node:path";
import type { Logger } from "pino";
import { canForkForThread } from "@getpaseo/protocol/doc-threads/forks";
import { isDelegatedAgent, isSelectionAskAgent } from "@getpaseo/protocol/agent-labels";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { createAgentRunner } from "./delivery.js";
import { createAgentSender } from "./send.js";
import { ThreadForks } from "./forks.js";
import { findThreadMessage } from "./find-message.js";
import { DocThreadsService } from "./service.js";
import { DocThreadStore } from "./store.js";

/** Null when node:sqlite is missing: the feature is off. */
export async function openDocThreads(options: {
  paseoHome: string;
  logger: Logger;
  agentStorage: AgentStorage;
  agentManager: AgentManager;
  hasQueuedMessages(agentId: string): boolean;
}): Promise<{ service: DocThreadsService; store: DocThreadStore } | null> {
  const { agentManager, agentStorage, logger } = options;
  const store = await DocThreadStore.open({
    directory: path.join(options.paseoHome, "doc-threads"),
    logger,
  });
  if (!store) return null;
  const sender = createAgentSender({ agentManager, agentStorage, logger });
  const service = new DocThreadsService({
    store,
    logger,
    runner: createAgentRunner(agentManager, sender),
    createForks: (input) =>
      new ThreadForks({
        paseoHome: options.paseoHome,
        agentManager,
        agentStorage,
        sender,
        hasQueuedMessages: options.hasQueuedMessages,
        logger,
        ...input,
      }),
    agents: {
      async getAgentWorkspace(agentId) {
        const agent = agentManager.getAgent(agentId) ?? (await agentStorage.get(agentId));
        return agent ? { workspaceId: agent.workspaceId ?? "", cwd: agent.cwd } : null;
      },
      async getAgentTitle(agentId) {
        return (await agentStorage.get(agentId))?.title ?? null;
      },
      getMessage: (agentId, subject) => findThreadMessage(agentManager, agentId, subject),
      async forkRefusal(agentId) {
        const record = await agentStorage.get(agentId);
        if (record?.archivedAt) return "This agent is archived, so it cannot be forked";
        const agent = agentManager.getAgent(agentId) ?? record;
        return agent && canForkForThread(agent.provider)
          ? null
          : "This agent cannot answer from a fork";
      },
      async listAgents() {
        const records = await agentStorage.listActive();
        return records
          .filter(
            (record) =>
              !record.internal &&
              !record.background &&
              !isDelegatedAgent(record) &&
              !isSelectionAskAgent(record),
          )
          .sort((left, right) => lastUsed(right).localeCompare(lastUsed(left)))
          .map((record) => ({
            agentId: record.id,
            title: record.title?.trim() || record.id.slice(0, 8),
            provider: record.provider,
            running: agentManager.hasInFlightRun(record.id),
            cwd: record.cwd,
          }));
      },
    },
  });
  return { service, store };
}

function lastUsed(record: { lastUserMessageAt?: string | null; updatedAt: string }): string {
  return record.lastUserMessageAt ?? record.updatedAt;
}

export { DocThreadsService } from "./service.js";
export { createDocThreadsJsonParser, createDocThreadsRouter } from "./http.js";
