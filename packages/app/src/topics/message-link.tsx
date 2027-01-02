import { useCallback } from "react";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { openTopic } from "./navigation";
import { useTopics } from "./use-topics";
import { findTopic } from "./model";

export function TopicMessageLink({ id, title }: { id: string; title?: string }) {
  const current = useTopics((s) => findTopic(s.topics, id)?.title);
  const open = useCallback(() => openTopic(id), [id]);
  return (
    <Text
      accessibilityRole="link"
      onPress={open}
      numberOfLines={1}
      style={styles.link}
      testID={`topic-link-${id}`}
    >
      {current ?? title ?? "Open topic"} ↗
    </Text>
  );
}
const styles = StyleSheet.create((theme) => ({
  link: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.medium,
    paddingVertical: theme.spacing[1],
  },
}));
