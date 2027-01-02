import type { TopicSource } from "@getpaseo/protocol/topics";
import { router } from "expo-router";
import { create } from "zustand";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export function openTopic(id: string) {
  router.navigate({ pathname: "/topics", params: { topicId: id } });
}
export function openTopicList() {
  router.navigate("/topics");
}

export const useTopicJump = create<{ target: TopicSource | null; highlight: TopicSource | null }>(
  () => ({ target: null, highlight: null }),
);
export function openTopicSource(source: TopicSource) {
  const target = { ...source };
  useTopicJump.setState({ target, highlight: null });
  navigateToAgent({ serverId: source.serverId, agentId: source.agentId, asTab: true });
  setTimeout(() => {
    if (useTopicJump.getState().target === target) useTopicJump.setState({ target: null });
  }, 15000);
}
export function finishTopicJump(target: TopicSource) {
  if (useTopicJump.getState().target !== target) return;
  useTopicJump.setState({ target: null, highlight: target });
  setTimeout(() => {
    if (useTopicJump.getState().highlight === target) useTopicJump.setState({ highlight: null });
  }, 2500);
}
