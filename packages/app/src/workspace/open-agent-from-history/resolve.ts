import type { Agent } from "@/stores/session-store";

export type HistoryRestore = "agent" | "workspace";

/** A cold directory is not evidence that an agent or its workspace was archived. */
export function resolveHistoryRestore(input: {
  fromHistory: boolean;
  agent: Pick<Agent, "archivedAt"> | undefined;
  hasWorkspace: boolean;
  hasHydratedWorkspaces: boolean;
}): HistoryRestore | null {
  if (!input.fromHistory || !input.agent) return null;
  if (input.agent.archivedAt) return "agent";
  // Older clients could bring the agent back but leave its workspace archived.
  return input.hasHydratedWorkspaces && !input.hasWorkspace ? "workspace" : null;
}
