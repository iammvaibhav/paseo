import { useSessionStore, type Agent } from "@/stores/session-store";
import type { VoiceAgentRef } from "./voice-runtime";

/** An agent that was just asked something may not run yet; after this long it already answered. */
const START_GRACE_MS = 5_000;

export function readAgent({ serverId, agentId }: VoiceAgentRef): Agent | null {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
}

/** What the user calls it. */
export function spokenAgentName(agent: Agent | null | undefined): string {
  return agent?.title?.trim() || agent?.name?.trim() || "(untitled)";
}

/** Calls back once when the agent's running turn ends. Returns how to stop. */
export function watchAnswer(agent: VoiceAgentRef, onAnswered: (name: string) => void): () => void {
  let hasRun = false;
  const check = () => {
    const isRunning = readAgent(agent)?.status === "running";
    if (isRunning) hasRun = true;
    else if (hasRun) finish();
  };
  const unsubscribe = useSessionStore.subscribe(check);
  const grace = setTimeout(() => {
    hasRun = true;
    check();
  }, START_GRACE_MS);
  const stop = () => {
    clearTimeout(grace);
    unsubscribe();
  };
  function finish(): void {
    stop();
    onAnswered(spokenAgentName(readAgent(agent)));
  }
  check();
  return stop;
}
