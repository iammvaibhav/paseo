import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { UrlFrame } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";

/** What the site's page posts as soon as it runs (patch 6 lets the Mac app hear it too). */
const greeting = z.object({ openArtifacts: z.literal("shell_hello") });
const isReady = (message: unknown) => greeting.safeParse(message).success;

/** An artifact of the site, or why there is none, never a blank area. */
export function ArtifactFrame(props: {
  url: string;
  /** The address without what only an embed needs. */
  browserUrl: string;
  title: string;
  theme: PluginTheme;
  testID?: string;
}) {
  const { url, browserUrl, title, theme, testID } = props;
  const [attempt, setAttempt] = useState(0);
  const styles = useMemo(() => {
    const button = {
      paddingVertical: 6,
      paddingHorizontal: 12,
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 6,
    };
    return {
      screen: {
        flex: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 12,
        padding: 24,
      },
      title: { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 },
      actions: { flexDirection: "row" as const, gap: 8 },
      button,
      label: { color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 },
    };
  }, [theme]);

  return (
    <UrlFrame
      key={attempt}
      url={url}
      title={title}
      testID={testID}
      isReady={isReady}
      fallback={
        <View style={styles.screen} testID="artifact-failed">
          <Text style={styles.title}>This artifact did not load.</Text>
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setAttempt((count) => count + 1)}
              style={styles.button}
            >
              <Text style={styles.label}>Try again</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => void openExternalUrl(browserUrl)}
              style={styles.button}
            >
              <Text style={styles.label}>Open in browser</Text>
            </Pressable>
          </View>
        </View>
      }
    />
  );
}
