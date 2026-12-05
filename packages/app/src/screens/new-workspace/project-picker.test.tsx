// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { HostProjectListItem } from "@/projects/host-projects";
import { useNewWorkspaceProjectPicker } from "./project-picker";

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
]);
const ALLOW_ALL = new Map([
  ["host", true],
  ["work", true],
]);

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
    expect(result.current.projectTriggerLabel).toBe("paseo");
    expect(result.current.projectTriggerHost).toBe("Work");
  });
});
