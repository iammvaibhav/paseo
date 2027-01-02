import type { AgentManager } from "../../agent-manager.js";
import type { AgentStorage } from "../../agent-storage.js";

export const RESTART_RESUME_GRACE_MS = 10 * 60_000;

export interface RestartInterruption {
  title?: string;
  lastMessage: string | null;
  /** Identifies the interrupted run, so a later restart does not report it again. */
  token: string;
}

/**
 * A daemon restart closes a running target mid-turn, and its subscription survives. When the
 * run resumes (restart recovery or the deploy nudge restarts it), the subscription reports it
 * as usual. When nothing resumes it within the grace period, the subscriber has to hear that
 * the run was cut short, or it waits on a run that will never finish.
 *
 * Resolves null when the target was not interrupted by the restart, once its resumed run
 * starts, or on abort; resolves the interruption when no run starts within the grace period.
 */
export async function awaitResumedRun(input: {
  agentManager: Pick<AgentManager, "getAgent" | "subscribe" | "getLastAssistantMessage">;
  agentStorage: Pick<AgentStorage, "get">;
  agentId: string;
  signal: AbortSignal;
  graceMs?: number;
}): Promise<RestartInterruption | null> {
  const { agentManager, agentId, signal } = input;
  if (agentManager.getAgent(agentId)?.lifecycle === "running") return null;
  const stored = await input.agentStorage.get(agentId);
  // Shutdown closes a mid-turn agent with error attention; any other state is a real outcome.
  const interrupted =
    stored?.lastStatus === "closed" &&
    stored.requiresAttention === true &&
    stored.attentionReason === "error";
  if (!stored || !interrupted) return null;

  // The caller stops on abort; resolving keeps the abort out of the failure log.
  const { promise: resumedRun, resolve } = Promise.withResolvers<boolean>();
  const unsubscribe = agentManager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.lifecycle === "running") resolve(true);
    },
    { agentId, replayState: false },
  );
  const timer = setTimeout(() => resolve(false), input.graceMs ?? RESTART_RESUME_GRACE_MS);
  const onAbort = () => resolve(true);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted || agentManager.getAgent(agentId)?.lifecycle === "running") {
    resolve(true);
  }
  const resumed = await resumedRun;
  clearTimeout(timer);
  unsubscribe();
  signal.removeEventListener("abort", onAbort);
  if (resumed) return null;

  return {
    ...(stored.title ? { title: stored.title } : {}),
    lastMessage: await agentManager.getLastAssistantMessage(agentId),
    token: `restart:${stored.attentionTimestamp ?? stored.updatedAt}`,
  };
}
