import type { HostProjectListItem } from "@/projects/host-projects";
import { createProjectIconTarget, type ProjectIconTarget } from "@/projects/icon-target";

/** One icon per project, read from the selected host when the project is there, else any host. */
export function buildNewWorkspaceProjectIconTargets(
  projects: readonly HostProjectListItem[],
  serverId: string,
): ProjectIconTarget[] {
  return projects.flatMap((project) => {
    const host =
      project.hosts.find((candidate) => candidate.serverId === serverId) ?? project.hosts[0];
    if (!host) return [];
    const target = createProjectIconTarget({ projectViewKey: project.viewKey, placement: host });
    return target ? [target] : [];
  });
}
