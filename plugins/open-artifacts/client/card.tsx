import { type PluginTimelineItemProps, useAgent, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { ArtifactFrame } from "./artifact-frame.js";
import { TYPE_ICONS, useArtifacts, useSiteOrigin } from "./artifacts.js";
import type { ArtifactCard } from "./tool-call.js";

const FRAME_HEIGHT = 480;

/** An artifact in the chat of the agent that made it: the live editor, or a line on a phone. */
export function ArtifactTimelineCard(props: PluginTimelineItemProps<ArtifactCard>) {
  const { item, theme, layout } = props;
  const { id, created } = item.data;
  const origin = useSiteOrigin();
  const { data } = useArtifacts();
  const workspaceId = useAgent(props.agentId, (agent) => agent.workspaceId);
  const workspace = useWorkspaceLayout(workspaceId ?? "");
  const artifact = data?.find((candidate) => candidate.id === id);
  const title = artifact?.title ?? item.data.title ?? "Artifact";
  const styles = useMemo(
    () => ({
      card: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        overflow: "hidden" as const,
        marginVertical: 4,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 12,
      },
      title: {
        flex: 1,
        minWidth: 0,
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.base ?? 14,
      },
      action: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 },
      frame: { height: FRAME_HEIGHT, borderTopWidth: 1, borderTopColor: theme.colors.border },
    }),
    [theme],
  );

  return (
    <View style={styles.card} testID={`artifact-card-${id}`}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${title}`}
        disabled={workspaceId === null}
        onPress={() => workspace.open({ panelId: "artifact", params: { id } })}
        style={styles.header}
      >
        <Icon
          name={TYPE_ICONS[artifact?.type ?? ""] ?? "Shapes"}
          size={16}
          color={theme.colors.foregroundMuted}
        />
        <Text numberOfLines={1} style={styles.title}>
          {title}
        </Text>
        <Text style={styles.action}>{created ? "Open" : "Updated"}</Text>
      </Pressable>
      {created && origin && !layout.compact ? (
        <View style={styles.frame}>
          <ArtifactFrame
            url={`${origin}/a/${id}?ask=0`}
            browserUrl={`${origin}/a/${id}`}
            title={title}
            theme={theme}
          />
        </View>
      ) : null}
    </View>
  );
}
