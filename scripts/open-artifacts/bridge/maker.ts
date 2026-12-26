import type { Paseo, PaseoAgent } from "./paseo.ts";
import type { BridgeStore } from "./store.ts";

interface Deps {
  paseo: Paseo;
  store: BridgeStore;
}

/**
 * Puts an artifact in its agent's workspace and sends comments on it there. When Paseo does not
 * find the agent, as when its host is asleep, the id is kept for `linkWaiting`.
 */
export async function linkToAgent(
  { paseo, store }: Deps,
  artifactId: string,
  agentId: string,
): Promise<PaseoAgent | null> {
  let agent: PaseoAgent | null = null;
  let reason = "not found";
  try {
    agent = await paseo.findAgent(agentId);
  } catch (error) {
    reason = String(error);
  }
  if (!agent) {
    console.error(`${artifactId} waits for its agent ${agentId}: ${reason}`);
    store.keepMaker(artifactId, agentId);
    return null;
  }
  store.addLink({
    artifactId,
    agentId: agent.id,
    agentName: agent.title ?? agent.name,
    serverId: agent.serverId,
    host: agent.host,
    workspaceId: agent.workspaceId,
  });
  return agent;
}

/** Looks again for the agents that were not found. True when an artifact got its link. */
export async function linkWaiting(deps: Deps): Promise<boolean> {
  let linked = false;
  for (const [artifactId, agentId] of deps.store.waitingMakers()) {
    if (await linkToAgent(deps, artifactId, agentId)) linked = true;
  }
  return linked;
}
