// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { HostProjectListItem } from "@/projects/host-projects";
import { NO_PROJECT_OPTION_ID, useNewWorkspaceProjectPicker } from "./project-picker";

function project(input: {
  viewKey: string;
  projectKey: string | null;
  projectId: string;
  projectName: string;
}): HostProjectListItem {
  return {
    ...input,
    projectKind: "git",
    iconWorkingDir: `/work/${input.projectId}`,
    hosts: [
      {
        serverId: "host",
        projectId: input.projectId,
        iconWorkingDir: `/work/${input.projectId}`,
        worktreeSupport: "supported",
      },
    ],
    workspaceKeys: [],
  };
}

const HOST_LABELS = new Map([
  ["host", "Dev"],
  ["work", "Work"],
  ["new-host", "New"],
  ["old-host", "Old"],
]);
const ALLOW_ALL = new Map([
  ["host", true],
  ["work", true],
  ["new-host", true],
  ["old-host", true],
]);

/** The picker row for a project on one host. */
function optionId(serverId: string, viewKey: string): string {
  return `project:${JSON.stringify([serverId, viewKey])}`;
}
const NO_PROJECT_UNSUPPORTED = {
  supported: false,
  requested: false,
  projectsLoaded: true,
  label: "No project",
};

function hostProject(
  serverId: string,
  projectId: string,
  projectName: string,
): HostProjectListItem {
  return {
    viewKey: `["${serverId}","${projectId}"]`,
    projectKey: null,
    projectName,
    projectKind: "git",
    iconWorkingDir: `/work/${projectId}`,
    hosts: [
      {
        serverId,
        projectId,
        iconWorkingDir: `/work/${projectId}`,
        worktreeSupport: "supported",
      },
    ],
    workspaceKeys: [],
  };
}

interface PickerProps {
  serverId: string;
  projects: HostProjectListItem[];
  supported: boolean;
  requested?: boolean;
  projectsLoaded?: boolean;
  lastActiveProject?: HostProjectListItem | null;
}

function renderPicker(initialProps: PickerProps) {
  return renderHook(
    (props: PickerProps) =>
      useNewWorkspaceProjectPicker({
        selectedServerId: props.serverId,
        projects: props.projects,
        routeProject: null,
        routeProjectContextViewKey: null,
        lastActiveProject: props.lastActiveProject ?? null,
        allowAllProjects: true,
        hostLabelByServerId: HOST_LABELS,
        allowAllProjectsByServerId: ALLOW_ALL,
        noProject: {
          supported: props.supported,
          requested: props.requested ?? false,
          projectsLoaded: props.projectsLoaded ?? true,
          label: "No project",
        },
      }),
    { initialProps },
  );
}

describe("No project in New workspace", () => {
  const api = hostProject("new-host", "api", "API");
  const web = hostProject("new-host", "web", "Web");
  const legacy = hostProject("old-host", "legacy", "Legacy");

  it("starts with no project on a host that has no projects", () => {
    const { result } = renderPicker({ serverId: "new-host", projects: [], supported: true });

    expect(result.current.choice).toEqual({ kind: "no-project" });
    expect(result.current.selectedProject).toBeNull();
    expect(result.current.selectedSourceDirectory).toBeNull();
    expect(result.current.selectedProjectOptionId).toBe(NO_PROJECT_OPTION_ID);
    expect(result.current.projectPickerOptions).toEqual([
      { id: NO_PROJECT_OPTION_ID, label: "No project", pinned: true },
    ]);
  });

  it("waits for the host's projects before starting with no project", () => {
    const { result, rerender } = renderPicker({
      serverId: "new-host",
      projects: [],
      supported: true,
      projectsLoaded: false,
    });
    expect(result.current.choice).toEqual({ kind: "unset" });

    rerender({ serverId: "new-host", projects: [api], supported: true, projectsLoaded: true });
    expect(result.current.choice).toEqual({ kind: "project", project: api });
  });

  it("keeps the existing project default and pins No project above the projects", () => {
    const { result } = renderPicker({
      serverId: "new-host",
      projects: [api, web],
      supported: true,
      lastActiveProject: web,
    });

    expect(result.current.choice).toEqual({ kind: "project", project: web });
    expect(result.current.projectPickerOptions.map((option) => option.id)).toEqual([
      NO_PROJECT_OPTION_ID,
      optionId("new-host", api.viewKey),
      optionId("new-host", web.viewKey),
    ]);

    act(() => result.current.handleSelectProjectOption(NO_PROJECT_OPTION_ID));
    expect(result.current.choice).toEqual({ kind: "no-project" });
    expect(result.current.selectedProject).toBeNull();
    expect(result.current.selectedSourceDirectory).toBeNull();

    act(() => result.current.handleSelectProjectOption(optionId("new-host", api.viewKey)));
    expect(result.current.choice).toEqual({ kind: "project", project: api });
  });

  it("starts with no project when the route asks for it, even with projects", () => {
    const { result } = renderPicker({
      serverId: "new-host",
      projects: [api],
      supported: true,
      requested: true,
    });

    expect(result.current.choice).toEqual({ kind: "no-project" });
  });

  it("offers no project only on a host that supports it", () => {
    const { result } = renderPicker({
      serverId: "old-host",
      projects: [legacy],
      supported: false,
      requested: true,
    });

    expect(result.current.choice).toEqual({ kind: "project", project: legacy });
    expect(result.current.projectPickerOptions.map((option) => option.id)).toEqual([
      optionId("old-host", legacy.viewKey),
    ]);
    act(() => result.current.handleSelectProjectOption(NO_PROJECT_OPTION_ID));
    expect(result.current.choice).toEqual({ kind: "project", project: legacy });
  });

  it("leaves no project for the other host's default project when that host cannot use it", () => {
    const projects = [api, legacy];
    const { result, rerender } = renderPicker({ serverId: "new-host", projects, supported: true });
    act(() => result.current.handleSelectProjectOption(optionId("new-host", api.viewKey)));
    act(() => result.current.handleSelectProjectOption(NO_PROJECT_OPTION_ID));
    expect(result.current.choice).toEqual({ kind: "no-project" });

    rerender({ serverId: "old-host", projects, supported: false });
    expect(result.current.choice).toEqual({ kind: "project", project: legacy });
    expect(result.current.selectedSourceDirectory).toBe("/work/legacy");

    rerender({ serverId: "new-host", projects, supported: true });
    expect(result.current.choice).toEqual({ kind: "no-project" });
  });

  it("starts with no project after switching to a host that has no projects", () => {
    const { result, rerender } = renderPicker({
      serverId: "old-host",
      projects: [legacy],
      supported: false,
    });
    expect(result.current.choice).toEqual({ kind: "project", project: legacy });

    rerender({ serverId: "new-host", projects: [legacy], supported: true });
    expect(result.current.choice).toEqual({ kind: "no-project" });
  });
});

describe("useNewWorkspaceProjectPicker", () => {
  it("preserves a manual choice when the routed project hydrates", () => {
    const routePlacement = project({
      viewKey: '["host","route-local"]',
      projectKey: null,
      projectId: "route-local",
      projectName: "Route project",
    });
    const hydratedRouteProject = project({
      viewKey: "remote:github.com/acme/route",
      projectKey: "remote:github.com/acme/route",
      projectId: "route-local",
      projectName: "Route project",
    });
    const manualProject = project({
      viewKey: "remote:github.com/acme/manual",
      projectKey: "remote:github.com/acme/manual",
      projectId: "manual-local",
      projectName: "Manual project",
    });
    const { result, rerender } = renderHook(
      ({ routeProject, projects }) =>
        useNewWorkspaceProjectPicker({
          selectedServerId: "host",
          projects,
          routeProject,
          routeProjectContextViewKey: routePlacement.viewKey,
          lastActiveProject: null,
          allowAllProjects: true,
          hostLabelByServerId: HOST_LABELS,
          allowAllProjectsByServerId: ALLOW_ALL,
          noProject: NO_PROJECT_UNSUPPORTED,
        }),
      {
        initialProps: {
          routeProject: routePlacement,
          projects: [routePlacement, manualProject],
        },
      },
    );

    const manualOption = result.current.projectPickerOptions.find(
      (option) => option.label === manualProject.projectName,
    );
    expect(manualOption).toBeDefined();
    act(() => result.current.handleSelectProjectOption(manualOption!.id));
    expect(result.current.selectedProject).toEqual(manualProject);

    rerender({
      routeProject: hydratedRouteProject,
      projects: [hydratedRouteProject, manualProject],
    });

    expect(result.current.selectedProject).toEqual(manualProject);
  });

  it("lists a project once per host and names the picked row's host", () => {
    const shared = project({
      viewKey: "remote:github.com/acme/paseo",
      projectKey: "remote:github.com/acme/paseo",
      projectId: "paseo-dev",
      projectName: "paseo",
    });
    shared.hosts.push({
      serverId: "work",
      projectId: "paseo-work",
      iconWorkingDir: "/home/me/paseo",
      worktreeSupport: "supported",
    });
    const workOnly = project({
      viewKey: '["work","stackmod"]',
      projectKey: null,
      projectId: "stackmod",
      projectName: "stackmod",
    });
    workOnly.hosts[0]!.serverId = "work";
    // Stable across renders, as the screen's project list is.
    const projects = [shared, workOnly];
    const { result } = renderHook(() =>
      useNewWorkspaceProjectPicker({
        selectedServerId: "work",
        projects,
        routeProject: null,
        routeProjectContextViewKey: null,
        lastActiveProject: null,
        allowAllProjects: true,
        hostLabelByServerId: HOST_LABELS,
        allowAllProjectsByServerId: ALLOW_ALL,
        noProject: NO_PROJECT_UNSUPPORTED,
      }),
    );

    const rows = result.current.projectPickerOptions.map((option) => {
      const placement = result.current.placementByOptionId.get(option.id)!;
      return `${placement.project.projectName}@${placement.hostLabel}`;
    });
    expect(rows).toEqual(["paseo@Dev", "paseo@Work", "stackmod@Work"]);

    const workRow = result.current.projectPickerOptions.find((option) => {
      const placement = result.current.placementByOptionId.get(option.id)!;
      return placement.project === shared && placement.serverId === "work";
    });
    act(() => result.current.handleSelectProjectOption(workRow!.id));
    expect(result.current.selectedProject).toBe(shared);
    expect(result.current.selectedProjectOptionId).toBe(workRow!.id);
    expect(result.current.choice).toEqual({ kind: "project", project: shared });
    expect(result.current.projectTriggerHost).toBe("Work");
  });
});
