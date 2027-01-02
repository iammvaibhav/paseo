import { filterTopics, orderGroup, type TopicFilters } from "./model";
import type { Topic } from "./types";

export function decisionOrder(topics: readonly Topic[], query: string, filters: TopicFilters) {
  return orderGroup(filterTopics(topics, query, filters), "needs_you").map((topic) => topic.id);
}

/** Work forward from the selected row, wrapping if the reader started partway down.
 * Drop stale rows and include new asks before declaring the list empty. */
export function nextDecision(
  order: readonly string[],
  current: string,
  remaining: readonly string[],
) {
  const index = order.indexOf(current);
  if (index < 0 || remaining.includes(current)) return undefined;
  const pending = new Set(remaining);
  for (let i = 1; i < order.length; i++) {
    const id = order[(index + i) % order.length]!;
    if (pending.has(id)) return id;
  }
  return remaining[0] ?? null;
}
