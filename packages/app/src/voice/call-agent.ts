import { useSessionStore, type Agent } from "@/stores/session-store";
import type { VoiceAgentRef } from "./voice-runtime";

export function readAgent({ serverId, agentId }: VoiceAgentRef): Agent | null {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
}

/** What the user calls it. */
export function spokenAgentName(agent: Agent | null | undefined): string {
  return agent?.title?.trim() || agent?.name?.trim() || "(untitled)";
}
