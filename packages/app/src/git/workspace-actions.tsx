import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GitActionsSplitButton } from "@/git/actions-split-button";
import { GIT_ACTION_ICONS } from "@/git/action-icons";
import { useRepositoryContext } from "@/git/repository-context";
import { useGitActions } from "@/git/use-actions";

// The host reports a nested repository's changes only while a Changes or Diff pane shows it. It
// keeps an unobserved reading for 90 seconds, so asking more often returns the same answer.
const NESTED_STATUS_POLL_MS = 120_000;

interface WorkspaceActionsProps {
  serverId: string;
  workspaceId: string;
  /** The workspace directory. */
  cwd: string;
  enabled: boolean;
}

/** Git actions for the repository selected in the workspace, named when it is a nested one. */
export function WorkspaceActions({ serverId, workspaceId, cwd, enabled }: WorkspaceActionsProps) {
  const repository = useRepositoryContext({
    serverId,
    workspaceRoot: cwd,
    includeChanges: false,
    enabled,
  });
  const isNestedRepository = repository.repositoryPath !== null;
  const { gitActions } = useGitActions({
    serverId,
    workspaceId,
    cwd: repository.cwd,
    isNestedRepository,
    statusPollMs: enabled && isNestedRepository ? NESTED_STATUS_POLL_MS : undefined,
    icons: GIT_ACTION_ICONS,
  });

  if (!isNestedRepository) return <GitActionsSplitButton gitActions={gitActions} />;
  return (
    <View style={styles.row}>
      <Text style={styles.repository} numberOfLines={1} testID="workspace-actions-repository">
        {repository.repositoryPath}
      </Text>
      <GitActionsSplitButton gitActions={gitActions} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  repository: {
    flexShrink: 1,
    maxWidth: 160,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
