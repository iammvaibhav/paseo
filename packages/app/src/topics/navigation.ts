import type { TopicSource, TopicAgent } from "@getpaseo/protocol/topics";
import { router } from "expo-router";
import { create } from "zustand";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export function openTopic(id: string) {
  router.navigate({ pathname: "/topics", params: { topicId: id } });
}
export function openTopicList() {
  router.navigate("/topics");
}

export type TopicJump = TopicSource | Pick<TopicAgent, "agentId" | "serverId" | "name">;
export const useTopicJump = create<{ target: TopicJump | null; highlight: TopicSource | null }>(
  () => ({ target: null, highlight: null }),
);
export function openTopicSource(source: TopicJump) {
  const target = { ...source };
  useTopicJump.setState({ target, highlight: null });
  navigateToAgent({
    serverId: source.serverId,
    agentId: source.agentId,
    asTab: true,
    title: "name" in source ? source.name : undefined,
  });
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
