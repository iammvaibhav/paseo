import { useCallback, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { StartedThread } from "@/threads/started-thread";
import type { FileThreads } from "./use-file-threads";

/** A thread on lines of a file. It stands at them, so it quotes them only once they changed. */
export function ThreadView({
  thread,
  model,
  onMinimise,
}: {
  thread: DocThread;
  model: FileThreads;
  /** Where the thread can be put away at its lines. */
  onMinimise?(threadId: string): void;
}) {
  const { t } = useTranslation();
  const minimise = useCallback(() => onMinimise?.(thread.id), [onMinimise, thread.id]);
  const isOutdated = thread.placement?.outdated === true;
  return (
    <FileThreadCard testID={`file-thread-${thread.id}`}>
      {isOutdated ? (
        <Text style={styles.outdated} testID="file-thread-outdated">
          {t("fileThreads.outdatedHint")}
        </Text>
      ) : null}
      <StartedThread
        serverId={model.serverId}
        thread={thread}
        actions={model}
        draftKey={`file:${thread.id}`}
        quote={isOutdated ? thread.anchor.quote : null}
        title={thread.agentTitle ?? undefined}
        autoFocus={false}
        onMinimise={onMinimise ? minimise : undefined}
      />
    </FileThreadCard>
  );
}

export function FileThreadCard({ children, testID }: { children: ReactNode; testID: string }) {
  return (
    <View style={styles.card} testID={testID}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius["2xl"],
  },
  outdated: {
    color: theme.colors.palette.amber[500],
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[3],
  },
}));
