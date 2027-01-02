import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { getForgePresentation } from "@/git/forge";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import type { RepositoryPullRequest } from "@/git/repository-pull-requests";

/** Every pull request raised from the workspace, labelled by repository. */
export function RepositoryPullRequestList({
  pullRequests,
  active,
  onSelect,
}: {
  pullRequests: RepositoryPullRequest[];
  active: RepositoryPullRequest;
  onSelect: (repositoryPath: string | null) => void;
}) {
  return (
    <View style={styles.list} accessibilityRole="tablist" testID="repository-pull-requests">
      {pullRequests.map((pullRequest) => (
        <RepositoryPullRequestRow
          key={pullRequest.repositoryPath ?? ""}
          pullRequest={pullRequest}
          selected={pullRequest === active}
          onSelect={onSelect}
        />
      ))}
    </View>
  );
}

function RepositoryPullRequestRow({
  pullRequest,
  selected,
  onSelect,
}: {
  pullRequest: RepositoryPullRequest;
  selected: boolean;
  onSelect: (repositoryPath: string | null) => void;
}) {
  const { t } = useTranslation();
  const { repositoryPath, title, hint } = pullRequest;
  const handlePress = useCallback(() => onSelect(repositoryPath), [onSelect, repositoryPath]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const rowStyle = useMemo(() => [styles.row, selected && styles.rowSelected], [selected]);
  const repositoryLabel = repositoryPath ?? t("workspace.git.repositories.root");
  const number = `${getForgePresentation(hint.forge).numberPrefix}${hint.number}`;
  return (
    <PressHighlight
      accessibilityRole="tab"
      accessibilityState={accessibilityState}
      accessibilityLabel={`${repositoryLabel} ${number} ${title}`}
      testID={`repository-pull-request-${repositoryPath ?? "root"}`}
      onPress={handlePress}
      style={rowStyle}
      highlightStyle={styles.rowHighlighted}
    >
      <PullRequestStateIcon state={hint.state} size={14} />
      <Text style={styles.repository} numberOfLines={1}>
        {repositoryLabel}
      </Text>
      <Text style={styles.number}>{number}</Text>
      <Text style={styles.title} numberOfLines={1}>
        {title}
      </Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: {
    padding: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 30,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  rowHighlighted: {
    backgroundColor: theme.colors.surfaceHover,
  },
  rowSelected: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  repository: {
    flexShrink: 0,
    maxWidth: "45%",
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  number: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
