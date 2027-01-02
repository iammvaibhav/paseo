import { openAgentFromHistory } from "@/workspace/open-agent-from-history";
import { parseHistoryAskAgentOpenUrl } from "./open-agent-link-parse";

export { parseHistoryAskAgentOpenUrl } from "./open-agent-link-parse";

/**
 * Open an agent the same way History list rows do.
 * Returns true when the URL was an agent deep link (handled or in-flight).
 */
export function openHistoryAskAgentLink(url: string, title?: string | null): boolean {
  const target = parseHistoryAskAgentOpenUrl(url);
  if (!target) {
    return false;
  }

  openAgentFromHistory({ ...target, title });
  return true;
}
