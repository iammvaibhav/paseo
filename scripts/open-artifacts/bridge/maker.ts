import type { Paseo, PaseoAgent } from "./paseo.ts";
import type { BridgeStore } from "./store.ts";

/** Puts an artifact in its agent's workspace and sends comments on it there. */
export async function linkToAgent(
  { paseo, store }: { paseo: Paseo; store: BridgeStore },
  artifactId: string,
  agentId: string,
): Promise<PaseoAgent | null> {
  const agent = await paseo.findAgent(agentId);
  if (!agent) return null;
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
