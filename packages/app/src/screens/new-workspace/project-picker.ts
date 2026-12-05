import { useCallback, useEffect, useMemo, useState } from "react";
import type { ComboboxOption as ComboboxOptionType } from "@/components/ui/combobox";
import { isWorkspaceArchivePending } from "@/contexts/session-workspace-upserts";
import {
  canCreateWorkspaceForHostProject,
  filterWorkspaceProjectsForHost,
  getHostProjectSourceDirectory,
  resolveInitialWorkspaceProject,
  type HostProjectListItem,
} from "@/projects/host-projects";
import { compareNames } from "@/utils/collation";
import {
  createManualProjectSelectionContextKey,
  createProjectSelectionContextKey,
  createProjectSelection,
  reconcileProjectSelection,
  resolveInitialProjectSelectionSource,
  resolveProjectSelection,
  type ProjectSelection,
  type ProjectSelectionContext,
} from "./project-selection";

const PROJECT_OPTION_PREFIX = "project:";

interface NewWorkspaceProjectPickerInput {
  selectedServerId: string;
  projects: HostProjectListItem[];
  routeProject: HostProjectListItem | null;
  routeProjectContextViewKey: string | null;
  lastActiveProject: HostProjectListItem | null;
  allowAllProjects: boolean;
  /** Every host the picker lists projects from, by serverId. */
  hostLabelByServerId: ReadonlyMap<string, string>;
  /** COMPAT(workspaceMultiplicity): per host, whether non-worktree projects are selectable. */
  allowAllProjectsByServerId: ReadonlyMap<string, boolean>;
}

/** One row of the project picker: a project on one host. */
export interface ProjectPlacementOption {
  project: HostProjectListItem;
  serverId: string;
  hostLabel: string;
}

interface NewWorkspaceProjectPickerState {
  selectedProject: HostProjectListItem | null;
  selectedSourceDirectory: string | null;
  projectPickerOptions: ComboboxOptionType[];
  /** Picking a row selects its project and its host. */
  placementByOptionId: Map<string, ProjectPlacementOption>;
  selectedProjectOptionId: string;
  projectTriggerLabel: string;
  handleSelectProjectOption: (id: string) => void;
}

function projectOptionId(serverId: string, viewKey: string): string {
  return `${PROJECT_OPTION_PREFIX}${JSON.stringify([serverId, viewKey])}`;
}

/** Rows for every project on every host, sorted by project name, then host. */
function computeProjectOptionData(input: {
  projects: readonly HostProjectListItem[];
  hostLabelByServerId: ReadonlyMap<string, string>;
  allowAllProjectsByServerId: ReadonlyMap<string, boolean>;
}) {
  const rows: ProjectPlacementOption[] = [];
  for (const project of input.projects) {
    for (const { serverId } of project.hosts) {
      const hostLabel = input.hostLabelByServerId.get(serverId);
      if (hostLabel === undefined) continue;
      const allowAllProjects = input.allowAllProjectsByServerId.get(serverId) ?? false;
      if (!canCreateWorkspaceForHostProject({ project, serverId, allowAllProjects })) continue;
      rows.push({ project, serverId, hostLabel });
    }
  }
  rows.sort(
    (left, right) =>
      compareNames(left.project.projectName, right.project.projectName) ||
      compareNames(left.hostLabel, right.hostLabel),
  );
  const placementByOptionId = new Map<string, ProjectPlacementOption>();
  const options = rows.map((row) => {
    const id = projectOptionId(row.serverId, row.project.viewKey);
    placementByOptionId.set(id, row);
    return { id, label: row.project.projectName, description: row.hostLabel };
  });
  return { options, placementByOptionId };
}

/**
 * The project's name; with the host after it when another row shares the name, since the trigger
 * has no second line to show the host on.
 */
function resolveProjectTriggerLabel(input: {
  selectedProject: HostProjectListItem | null;
  selectedServerId: string;
  hostLabelByServerId: ReadonlyMap<string, string>;
  options: readonly ComboboxOptionType[];
}): string {
  const { selectedProject } = input;
  if (!selectedProject) return "Choose project";
  const name = selectedProject.projectName;
  const sameName = input.options.filter((option) => option.label === name).length;
  const hostLabel = input.hostLabelByServerId.get(input.selectedServerId);
  return sameName > 1 && hostLabel ? `${name} · ${hostLabel}` : name;
}

function resolveWorkspaceIdFromProjectWorkspaceKey(input: {
  selectedServerId: string;
  workspaceKey: string;
}): string | null {
  const prefix = `${input.selectedServerId}:`;
  return input.workspaceKey.startsWith(prefix) ? input.workspaceKey.slice(prefix.length) : null;
}

function hasPendingArchiveForProject(input: {
  selectedServerId: string;
  project: HostProjectListItem;
}): boolean {
  for (const workspaceKey of input.project.workspaceKeys) {
    const workspaceId = resolveWorkspaceIdFromProjectWorkspaceKey({
      selectedServerId: input.selectedServerId,
      workspaceKey,
    });
    if (
      workspaceId &&
      isWorkspaceArchivePending({ serverId: input.selectedServerId, workspaceId })
    ) {
      return true;
    }
  }

  return false;
}

export function useNewWorkspaceProjectPicker({
  selectedServerId,
  projects,
  routeProject,
  routeProjectContextViewKey,
  lastActiveProject,
  allowAllProjects,
  hostLabelByServerId,
  allowAllProjectsByServerId,
}: NewWorkspaceProjectPickerInput): NewWorkspaceProjectPickerState {
  const selectableProjects = useMemo(
    () =>
      filterWorkspaceProjectsForHost({ projects, serverId: selectedServerId, allowAllProjects }),
    [allowAllProjects, projects, selectedServerId],
  );
  const initialProject = useMemo(
    () =>
      resolveInitialWorkspaceProject({
        routeProject,
        lastActiveProject,
        projects: selectableProjects,
        serverId: selectedServerId,
        allowAllProjects,
      }),
    [allowAllProjects, lastActiveProject, routeProject, selectableProjects, selectedServerId],
  );

  const selectionContextKey = createProjectSelectionContextKey({
    selectedServerId,
    routeProjectViewKey: routeProjectContextViewKey,
    allowAllProjects,
  });
  const manualSelectionContextKey = createManualProjectSelectionContextKey({
    routeProjectViewKey: routeProjectContextViewKey,
  });
  const shouldPreserveMissingProject = useCallback(
    (project: HostProjectListItem) =>
      hasPendingArchiveForProject({
        selectedServerId,
        project,
      }),
    [selectedServerId],
  );
  const selectionContext = useMemo<ProjectSelectionContext>(
    () => ({
      contextKey: selectionContextKey,
      manualContextKey: manualSelectionContextKey,
      selectedServerId,
      initialProject,
      initialProjectSource: resolveInitialProjectSelectionSource({
        initialProject,
        routeProject,
        lastActiveProject,
      }),
      projects: selectableProjects,
      routeProject,
      lastActiveProject,
      shouldPreserveMissingProject,
    }),
    [
      initialProject,
      lastActiveProject,
      manualSelectionContextKey,
      routeProject,
      selectableProjects,
      selectedServerId,
      selectionContextKey,
      shouldPreserveMissingProject,
    ],
  );
  const [projectSelection, setProjectSelection] = useState<ProjectSelection>(() =>
    createProjectSelection(selectionContext),
  );

  useEffect(() => {
    setProjectSelection((current) => reconcileProjectSelection(current, selectionContext));
  }, [selectionContext]);

  const activeSelection = reconcileProjectSelection(projectSelection, selectionContext);
  const selectedProject = resolveProjectSelection(activeSelection, selectionContext);
  const { options: projectPickerOptions, placementByOptionId } = useMemo(
    () => computeProjectOptionData({ projects, hostLabelByServerId, allowAllProjectsByServerId }),
    [allowAllProjectsByServerId, hostLabelByServerId, projects],
  );
  // The screen moves to the row's host; the manual selection outlives that move.
  const handleSelectProjectOption = useCallback(
    (id: string) => {
      const placement = placementByOptionId.get(id);
      if (!placement) return;
      setProjectSelection({
        contextKey: manualSelectionContextKey,
        project: placement.project,
        originProject: placement.project,
        source: "manual",
      });
    },
    [manualSelectionContextKey, placementByOptionId],
  );

  return {
    selectedProject,
    selectedSourceDirectory: selectedProject
      ? getHostProjectSourceDirectory(selectedProject, selectedServerId)
      : null,
    projectPickerOptions,
    placementByOptionId,
    selectedProjectOptionId: selectedProject
      ? projectOptionId(selectedServerId, selectedProject.viewKey)
      : "",
    projectTriggerLabel: resolveProjectTriggerLabel({
      selectedProject,
      selectedServerId,
      hostLabelByServerId,
      options: projectPickerOptions,
    }),
    handleSelectProjectOption,
  };
}
