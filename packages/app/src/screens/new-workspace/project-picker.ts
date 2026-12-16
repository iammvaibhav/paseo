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
export const NO_PROJECT_OPTION_ID = "no-project";

/** What the new workspace is created in. */
export type NewWorkspaceProjectChoice =
  | { kind: "project"; project: HostProjectListItem }
  | { kind: "no-project" }
  /** Nothing to create in yet: the host has no project it can use. */
  | { kind: "unset" };

interface NoProjectInput {
  /** The selected host can create a workspace with no project. */
  supported: boolean;
  /** The route asked to start with no project. */
  requested: boolean;
  /** The selected host's projects have loaded, so an empty list means it has none. */
  projectsLoaded: boolean;
  label: string;
}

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
  noProject: NoProjectInput;
}

/** One row of the project picker: a project on one host. */
export interface ProjectPlacementOption {
  project: HostProjectListItem;
  serverId: string;
  hostLabel: string;
}

interface NewWorkspaceProjectPickerState {
  choice: NewWorkspaceProjectChoice;
  /** The chosen project, or null when the choice is not a project. */
  selectedProject: HostProjectListItem | null;
  selectedSourceDirectory: string | null;
  projectPickerOptions: ComboboxOptionType[];
  /** Picking a row selects its project and its host. */
  placementByOptionId: Map<string, ProjectPlacementOption>;
  selectedProjectOptionId: string;
  /** The host the workspace is created on, shown after the project name; null until chosen. */
  projectTriggerHost: string | null;
  handleSelectProjectOption: (id: string) => void;
}

function projectOptionId(serverId: string, viewKey: string): string {
  return `${PROJECT_OPTION_PREFIX}${JSON.stringify([serverId, viewKey])}`;
}

/**
 * Rows for every project on every host, sorted by project name, then host. No project, when the
 * selected host supports it, leads the list.
 */
function computeProjectOptionData(input: {
  projects: readonly HostProjectListItem[];
  hostLabelByServerId: ReadonlyMap<string, string>;
  allowAllProjectsByServerId: ReadonlyMap<string, boolean>;
  noProjectOption: ComboboxOptionType | null;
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
  const projectOptions = rows.map((row) => {
    const id = projectOptionId(row.serverId, row.project.viewKey);
    placementByOptionId.set(id, row);
    return { id, label: row.project.projectName, description: row.hostLabel };
  });
  const options = input.noProjectOption
    ? [input.noProjectOption, ...projectOptions]
    : projectOptions;
  return { options, placementByOptionId };
}

/**
 * Before the user picks, a workspace starts with no project when the route asks for it or the host
 * has no project to offer. Otherwise the project default stands.
 */
function startsWithNoProject(input: {
  noProject: NoProjectInput;
  selectableProjectCount: number;
}): boolean {
  const { noProject } = input;
  if (noProject.requested) return true;
  return noProject.projectsLoaded && input.selectableProjectCount === 0;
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
  noProject,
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
  // Picking No project is remembered on its own, so a host that cannot use it shows its default
  // project and a host that can shows No project again.
  const [pickedNoProject, setPickedNoProject] = useState(false);

  useEffect(() => {
    setProjectSelection((current) => reconcileProjectSelection(current, selectionContext));
  }, [selectionContext]);

  const activeSelection = reconcileProjectSelection(projectSelection, selectionContext);
  const resolvedProject = resolveProjectSelection(activeSelection, selectionContext);
  const isNoProject =
    noProject.supported &&
    (pickedNoProject ||
      (activeSelection.source !== "manual" &&
        startsWithNoProject({ noProject, selectableProjectCount: selectableProjects.length })));
  const choice = useMemo<NewWorkspaceProjectChoice>(() => {
    if (isNoProject) return { kind: "no-project" };
    if (resolvedProject) return { kind: "project", project: resolvedProject };
    return { kind: "unset" };
  }, [isNoProject, resolvedProject]);
  const selectedProject = choice.kind === "project" ? choice.project : null;

  const noProjectOption = useMemo<ComboboxOptionType | null>(
    () =>
      noProject.supported
        ? { id: NO_PROJECT_OPTION_ID, label: noProject.label, pinned: true }
        : null,
    [noProject.label, noProject.supported],
  );
  const { options: projectPickerOptions, placementByOptionId } = useMemo(
    () =>
      computeProjectOptionData({
        projects,
        hostLabelByServerId,
        allowAllProjectsByServerId,
        noProjectOption,
      }),
    [allowAllProjectsByServerId, hostLabelByServerId, noProjectOption, projects],
  );
  // The screen moves to the row's host; the manual selection outlives that move.
  const handleSelectProjectOption = useCallback(
    (id: string) => {
      if (id === NO_PROJECT_OPTION_ID) {
        if (!noProject.supported) return;
        setPickedNoProject(true);
        // A host without No project falls back to its default, not to an earlier pick.
        setProjectSelection(createProjectSelection(selectionContext));
        return;
      }
      const placement = placementByOptionId.get(id);
      if (!placement) return;
      setPickedNoProject(false);
      setProjectSelection({
        contextKey: manualSelectionContextKey,
        project: placement.project,
        originProject: placement.project,
        source: "manual",
      });
    },
    [manualSelectionContextKey, noProject.supported, placementByOptionId, selectionContext],
  );

  return {
    choice,
    selectedProject,
    selectedSourceDirectory: selectedProject
      ? getHostProjectSourceDirectory(selectedProject, selectedServerId)
      : null,
    projectPickerOptions,
    placementByOptionId,
    selectedProjectOptionId: selectedOptionIdFor(choice, selectedServerId),
    projectTriggerHost:
      choice.kind === "unset" ? null : (hostLabelByServerId.get(selectedServerId) ?? null),
    handleSelectProjectOption,
  };
}

function selectedOptionIdFor(choice: NewWorkspaceProjectChoice, serverId: string): string {
  if (choice.kind === "no-project") return NO_PROJECT_OPTION_ID;
  if (choice.kind === "project") return projectOptionId(serverId, choice.project.viewKey);
  return "";
}
