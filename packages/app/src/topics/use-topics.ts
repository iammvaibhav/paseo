import type { Topic, TopicCommand, TopicSource } from "@getpaseo/protocol/topics";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useHosts, useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

interface TopicFeed {
  hub: string;
  topics: readonly Topic[];
  placements: Map<string, Topic[]>;
  loading: boolean;
  available: boolean;
  error: string | null;
  send: (cmd: TopicCommand) => Promise<void>;
  refresh: () => void;
}
const disconnected = async () => {
  throw new Error("Reconnect to Topics before sending.");
};
export const useTopics = create<TopicFeed>(() => ({
  hub: "",
  topics: [],
  placements: new Map(),
  loading: false,
  available: false,
  error: null,
  send: disconnected,
  refresh: () => {},
}));
export function placementKey({ serverId, agentId, threadId, itemId, commentId }: TopicSource) {
  return JSON.stringify([serverId, agentId, threadId ?? null, threadId ? commentId : itemId]);
}
function publish(items: Topic[], reset: boolean) {
  const current = reset ? [] : useTopics.getState().topics;
  const map = new Map(current.map((t) => [t.id, t]));
  for (const item of items) {
    if ((map.get(item.id)?.revision ?? 0) > item.revision) continue;
    for (const other of item.aliases) map.delete(other);
    map.set(item.id, item);
  }
  const topics = [...map.values()];
  const placements = new Map<string, Topic[]>();
  for (const topic of topics) {
    const seen = new Set<string>();
    for (const s of topic.sources) {
      if (s.fromTopic) continue;
      // Keep the first card in each discussion, including the former cards of merged topics.
      const surface = JSON.stringify([s.serverId, s.agentId, s.threadId, s.originTopicId]);
      if (seen.has(surface)) continue;
      seen.add(surface);
      const key = placementKey(s);
      const group = placements.get(key) ?? [];
      if (!group.includes(topic)) group.push(topic);
      placements.set(key, group);
    }
  }
  useTopics.setState({ topics, placements, available: true, loading: false, error: null });
}
/** One change reader for the whole app, not one subscription per mounted message. */
export function TopicSync() {
  const hosts = useHosts();
  const ids = useMemo(() => hosts.map((h) => h.serverId), [hosts]);
  const flags = useHostFeatureMap(ids, "topics");
  const serverId = ids.find((id) => flags.get(id)) ?? "";
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  useEffect(() => {
    if (!serverId) {
      useTopics.setState(useTopics.getInitialState());
      return;
    }
    if (!client || !connected) {
      useTopics.setState({
        loading: false,
        error: "Topics offline. Showing the last update.",
        send: disconnected,
      });
      return;
    }
    let controller: AbortController;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    async function read(signal: AbortSignal) {
      let since: number | undefined;
      while (!signal.aborted) {
        try {
          const result = await client!.syncTopics({ kind: "read", since }, signal);
          if (signal.aborted) return;
          if (result.items?.length || since === undefined || result.cursor !== since)
            publish(result.items ?? [], since === undefined || Number(result.cursor) < since);
          since = result.cursor;
        } catch (e) {
          if (signal.aborted) return;
          useTopics.setState({
            loading: false,
            error: e instanceof Error ? e.message : "Could not load topics",
          });
          retry = setTimeout(refresh, 5000);
          return;
        }
      }
    }
    function refresh() {
      if (!active) return;
      clearTimeout(retry);
      controller?.abort();
      controller = new AbortController();
      void read(controller.signal);
    }
    async function send(command: TopicCommand) {
      if (!active || useTopics.getState().error)
        throw new Error("Reconnect to Topics before sending.");
      try {
        const result = await client!.syncTopics({ kind: "app", command });
        if (active && result.items) publish(result.items, false);
      } catch (e) {
        refresh();
        throw e;
      }
    }
    useTopics.setState({
      hub: serverId,
      available: true,
      loading: !useTopics.getState().topics.length,
      refresh,
      send,
    });
    refresh();
    return () => {
      active = false;
      clearTimeout(retry);
      controller.abort();
    };
  }, [client, connected, serverId]);
  return null;
}
