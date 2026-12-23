import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  Combobox,
  ComboboxItem,
  type ComboboxOption,
  type ComboboxProps,
} from "@/components/ui/combobox";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarLabelSelectTrigger } from "@/components/ui/toolbar-label-trigger";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { RepositoryContext } from "./repository-context";
import { hasRepositoryChanges, sortRepositoriesForPicker } from "./repository-list";
import type { WorkspaceRepository } from "./use-repositories-query";

// A repository path never starts with a slash, so this id cannot shadow one.
const ROOT_OPTION_ID = "/";
const ThemedFolderGit2 = withUnistyles(FolderGit2);
const repositoryIcon = <ThemedFolderGit2 size={14} uniProps={mutedIconColorMapping} />;

/** Chooses which of a workspace's repositories its Changes, Diff and pull request panes show. */
export function RepositoryPicker({ context }: { context: RepositoryContext }) {
  const { t } = useTranslation();
  const { repositories, repositoryPath, selectRepository, refresh } = context;
  const anchorRef = useRef<View>(null);
  const [isOpen, setIsOpen] = useState(false);
  const rootLabel = t("workspace.git.repositories.root");
  const label = repositoryPath ?? rootLabel;
  const otherChangedCount = repositories.filter(
    (repository) => repository.path !== (repositoryPath ?? "") && hasRepositoryChanges(repository),
  ).length;

  const byId = useMemo(
    () => new Map(repositories.map((entry) => [entry.path || ROOT_OPTION_ID, entry])),
    [repositories],
  );
  const options = useMemo<ComboboxOption[]>(
    () =>
      sortRepositoriesForPicker(repositories).map((repository) => ({
        id: repository.path || ROOT_OPTION_ID,
        label: repository.path || rootLabel,
        description: repository.branch ?? undefined,
      })),
    [repositories, rootLabel],
  );

  const handleOpen = useCallback(() => {
    refresh();
    setIsOpen(true);
  }, [refresh]);
  const handleSelect = useCallback(
    (id: string) => selectRepository(id === ROOT_OPTION_ID ? null : id),
    [selectRepository],
  );
  const renderOption = useCallback<NonNullable<ComboboxProps["renderOption"]>>(
    (input) => <RepositoryOption {...input} repository={byId.get(input.option.id)} />,
    [byId],
  );

  return (
    <View ref={anchorRef} collapsable={false} style={styles.anchor}>
      <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <ToolbarLabelSelectTrigger
            testID="repository-picker-trigger"
            label={label}
            leading={repositoryIcon}
            badge={otherChangedCount > 0 ? `+${otherChangedCount}` : undefined}
            open={isOpen}
            onPress={handleOpen}
            accessibilityRole="button"
            accessibilityLabel={t("workspace.git.repositories.trigger", { name: label })}
          />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <Text style={styles.tooltipText}>
            {otherChangedCount > 0
              ? t("workspace.git.repositories.othersChanged", { count: otherChangedCount })
              : t("workspace.git.repositories.title")}
          </Text>
        </TooltipContent>
      </Tooltip>
      <Combobox
        options={options}
        value={repositoryPath ?? ROOT_OPTION_ID}
        onSelect={handleSelect}
        searchable
        searchPlaceholder={t("workspace.git.repositories.searchPlaceholder")}
        emptyText={t("workspace.git.repositories.empty")}
        title={t("workspace.git.repositories.title")}
        open={isOpen}
        onOpenChange={setIsOpen}
        anchorRef={anchorRef}
        desktopPlacement="bottom-start"
        desktopPreventInitialFlash
        desktopMinWidth={360}
        renderOption={renderOption}
      />
    </View>
  );
}

type RepositoryOptionProps = Parameters<NonNullable<ComboboxProps["renderOption"]>>[0] & {
  repository: WorkspaceRepository | undefined;
};

function RepositoryOption({
  option,
  selected,
  active,
  onPress,
  repository,
}: RepositoryOptionProps) {
  const marker = useMemo(
    () => (repository ? <RepositoryChangesMarker repository={repository} /> : null),
    [repository],
  );
  return (
    <ComboboxItem
      testID={`repository-option-${option.id}`}
      label={option.label}
      description={option.description}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={repositoryIcon}
      trailingSlot={marker}
    />
  );
}

function RepositoryChangesMarker({ repository }: { repository: WorkspaceRepository }) {
  const { t } = useTranslation();
  const { changes } = repository;
  if (!changes || !hasRepositoryChanges(repository)) return null;
  return (
    <View style={styles.marker} testID={`repository-changes-${repository.path || ROOT_OPTION_ID}`}>
      {changes.commitsAhead > 0 ? (
        <Text
          style={styles.commits}
          accessibilityLabel={t("workspace.git.repositories.commitsAhead", {
            count: changes.commitsAhead,
          })}
        >
          {`↑${changes.commitsAhead}`}
        </Text>
      ) : null}
      {changes.uncommitted ? (
        <View
          style={styles.uncommittedDot}
          accessibilityLabel={t("workspace.git.repositories.uncommitted")}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The branch beside it truncates first; the cap keeps a deep path from filling the header.
  anchor: {
    flexShrink: 0,
    minWidth: 0,
    maxWidth: "45%",
  },
  tooltipText: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.sm,
  },
  marker: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  commits: {
    fontSize: theme.fontSize.xs,
    color: theme.colors.foregroundMuted,
  },
  uncommittedDot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusWarning,
  },
}));
