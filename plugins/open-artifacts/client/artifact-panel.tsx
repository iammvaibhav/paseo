import { openExternalUrl, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { ArtifactFrame } from "./artifact-frame.js";
import { useArtifacts, useSiteOrigin, useUpdateArtifact } from "./artifacts.js";
import { IconButton } from "./icon-button.js";

export const artifactParams = z.object({
  id: z.string(),
  /** Opens at this comment; a message from the Ask panel is an `ask_` id. */
  comment: z.string().optional(),
});

function placeOf(comment: string | undefined): string {
  if (!comment) return "";
  return comment.startsWith("ask_") ? "?ask=1" : `?comment=${encodeURIComponent(comment)}`;
}

/** One artifact as a workspace tab: the site's own editor, with Paseo's links around it. */
export function ArtifactPanel(props: PluginWorkspacePanelProps<z.output<typeof artifactParams>>) {
  const { theme, params, tab, navigation } = props;
  const { setTitle } = tab;
  const origin = useSiteOrigin();
  const { data } = useArtifacts();
  const update = useUpdateArtifact();
  const toast = useToast();
  const artifact = data?.find((candidate) => candidate.id === params.id);
  const maker = artifact?.maker;
  const title = artifact?.title ?? "Artifact";
  const styles = useMemo(
    () => ({
      screen: { flex: 1, minHeight: 0 },
      bar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        paddingHorizontal: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      maker: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingVertical: 6,
      },
      text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 },
    }),
    [theme],
  );

  useEffect(() => {
    if (artifact) setTitle(artifact.title);
  }, [artifact, setTitle]);

  if (!origin) return <Loading />;
  const url = `${origin}/a/${params.id}`;

  function copyLink(): void {
    copyText(url).then(
      () => toast.show("Link copied"),
      () => toast.error("Could not copy the link"),
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.bar}>
        {maker && navigation ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel="Open the chat that made this"
            onPress={() =>
              navigation.openAgent({ agentId: maker.agentId, serverId: maker.serverId })
            }
            style={styles.maker}
          >
            <Icon name="MessageSquare" size={14} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={styles.text}>
              {maker.name ?? "Open chat"}
            </Text>
          </Pressable>
        ) : (
          <View style={styles.maker} />
        )}
        <IconButton icon="Link" label="Copy link" theme={theme} onPress={copyLink} />
        <IconButton
          icon="Pin"
          label={artifact?.pinned ? "Unpin" : "Pin"}
          theme={theme}
          active={artifact?.pinned}
          onPress={() => update.mutate({ id: params.id, pinned: !artifact?.pinned })}
        />
        <IconButton
          icon="ExternalLink"
          label="Open in browser"
          theme={theme}
          onPress={() => void openExternalUrl(url)}
        />
      </View>
      <ArtifactFrame
        url={`${url}${placeOf(params.comment)}`}
        browserUrl={url}
        title={title}
        theme={theme}
        testID="artifact-frame"
      />
    </View>
  );
}
