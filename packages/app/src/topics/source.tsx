import { useEffect, useRef, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { TopicSource } from "@getpaseo/protocol/topics";
import { useToast } from "@/contexts/toast-context";
import type { ChatFindProps } from "@/agent-stream/chat-find/types";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import { useChatThreads } from "@/threads/context";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getCurrentRouteLocation } from "@/navigation/workspace-route-navigation";
import { TopicCard } from "./card";
import { useTopics } from "./use-topics";
import { finishTopicJump, useTopicJump, type TopicJump } from "./navigation";

/** Message IDs can be reused for separate assistant segments. Prefer the exact position. */
function matches(item: StreamItem, t: TopicSource) {
  const cursor = item.timelineCursor;
  if (cursor && t.seq !== undefined && t.epoch === cursor.epoch) return cursor.anchorSeq === t.seq;
  return getStreamItemMessageId(item) === t.itemId;
}
export function useRevealTopic({
  serverId,
  agentId,
  epoch,
  items,
  visibleMessageIds,
  viewportRef,
  revealLoadedMessage,
  scrollToBottom,
  active,
}: Omit<ChatFindProps, "children" | "rewindSeq"> & { active: boolean; scrollToBottom(): void }) {
  const target = useTopicJump((s) =>
    s.target?.agentId === agentId && s.target.serverId === serverId ? s.target : null,
  );
  const chat = useChatThreads();
  const toast = useToast();
  const latest = useStableEvent(() => ({
    items,
    chat,
    visibleMessageIds,
    revealLoadedMessage,
    scrollToBottom,
  }));
  useEffect(() => {
    if (!target || !active || !epoch) return;
    let stopped = false;
    let frame = 0;
    let fetched = false;
    const deadline = Date.now() + 9000;
    const fail = () => {
      if (!stopped && useTopicJump.getState().target === target) {
        useTopicJump.setState({ target: null });
        toast.error("This discussion is no longer available.");
      }
    };
    function attempt(t: TopicJump) {
      if (stopped || useTopicJump.getState().target !== t) return;
      if (Date.now() > deadline) {
        fail();
        return;
      }
      // A retained chat can already be mounted behind the Topics screen.
      if (getCurrentRouteLocation().isFleetRoute) {
        frame = requestAnimationFrame(() => attempt(t));
        return;
      }
      const current = latest();
      if (!("itemId" in t)) {
        if (!viewportRef.current) {
          frame = requestAnimationFrame(() => attempt(t));
          return;
        }
        current.scrollToBottom();
        useTopicJump.setState({ target: null });
        return;
      }
      if (t.threadId) {
        const thread = current.chat?.threads.find((row) => row.id === t.threadId);
        if (thread && current.chat) {
          current.chat.openThread(thread.id);
          finishTopicJump(t);
          return;
        }
      } else {
        const item = current.items.find((value) => matches(value, t));
        if (item) {
          const id = getStreamItemMessageId(item);
          if (current.visibleMessageIds.has(id) && viewportRef.current?.scrollToMessage) {
            viewportRef.current.scrollToMessage(id);
            finishTopicJump(t);
            return;
          }
          current.revealLoadedMessage(id);
        } else if (!fetched && t.epoch === epoch && t.seq !== undefined) {
          fetched = true;
          void getHostRuntimeStore()
            .fetchAgentTimeline(
              serverId,
              agentId,
              planTimelinePromptJump({ epoch: t.epoch, seq: t.seq }),
            )
            .then(() => {
              if (!stopped) frame = requestAnimationFrame(() => attempt(t));
              return undefined;
            }, fail);
          return;
        }
      }
      frame = requestAnimationFrame(() => attempt(t));
    }
    // A retained stream restores its reading place on the second layout frame.
    // Give that position back to the host before overriding it with the user's jump.
    const reveal = () => attempt(target);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(reveal);
      });
    });
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
    };
  }, [active, agentId, epoch, latest, serverId, target, toast, viewportRef]);
}

export function TopicMessage({
  serverId,
  agentId,
  item,
  children,
}: {
  serverId: string;
  agentId: string;
  item: StreamItem;
  children: ReactNode;
}) {
  const id = getStreamItemMessageId(item);
  const pos = item.timelineCursor;
  const group = useTopics(
    (s) =>
      s.placements.get(JSON.stringify([serverId, agentId, null, id])) ??
      (pos
        ? s.placements.get(JSON.stringify([serverId, agentId, null, `seq:${pos.anchorSeq}`]))
        : undefined),
  );
  const highlighted = useTopicJump(
    ({ highlight: t }) =>
      !!t && !t.threadId && t.agentId === agentId && t.serverId === serverId && matches(item, t),
  );
  return (
    <>
      <View style={highlighted ? styles.highlight : undefined}>{children}</View>
      {group?.map((t) => (
        <View key={t.id} style={styles.slot}>
          <TopicCard topic={t} />
        </View>
      ))}
    </>
  );
}
export function ThreadTopic({
  serverId,
  agentId,
  threadId,
  commentId,
  children,
  scroll,
}: {
  serverId: string;
  agentId: string;
  threadId: string;
  commentId: string;
  children: ReactNode;
  scroll: (y: number) => void;
}) {
  const group = useTopics((s) =>
    s.placements.get(JSON.stringify([serverId, agentId, threadId, commentId])),
  );
  const highlighted = useTopicJump(
    ({ highlight: t }) =>
      t?.threadId === threadId && t.serverId === serverId && t.commentId === commentId,
  );
  const y = useRef<number | null>(null);
  const onLayout = useStableEvent((e: LayoutChangeEvent) => {
    y.current = e.nativeEvent.layout.y;
    if (highlighted) scroll(y.current);
  });
  useEffect(() => {
    if (highlighted && y.current !== null) scroll(y.current);
  }, [highlighted, scroll]);
  return (
    <View style={highlighted ? styles.highlight : undefined} onLayout={onLayout}>
      {children}
      {group?.map((t) => (
        <View key={t.id} style={styles.threadSlot}>
          <TopicCard topic={t} />
        </View>
      ))}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  slot: { marginVertical: theme.spacing[2] },
  threadSlot: { marginTop: theme.spacing[1.5] },
  highlight: { backgroundColor: theme.colors.threadHighlight },
}));
