import type { WorkspaceRepository } from "./use-repositories-query";

export function hasRepositoryChanges(repository: WorkspaceRepository): boolean {
  const { changes } = repository;
  return changes !== null && (changes.uncommitted || changes.commitsAhead > 0);
}

/** The workspace's own repository, then the ones with changes, each group in path order. */
export function sortRepositoriesForPicker(
  repositories: readonly WorkspaceRepository[],
): WorkspaceRepository[] {
  const rank = (repository: WorkspaceRepository) => {
    if (repository.path === "") return 0;
    return hasRepositoryChanges(repository) ? 1 : 2;
  };
  return [...repositories].sort(
    (left, right) => rank(left) - rank(right) || left.path.localeCompare(right.path),
  );
}

/**
 * Nested repositories whose branch can have a pull request of its own. A detached HEAD (how Git
 * leaves a submodule) and the default branch cannot, so no forge is asked about them.
 */
export function repositoriesWithOwnBranch(
  repositories: readonly WorkspaceRepository[],
): WorkspaceRepository[] {
  return repositories.filter(
    (repository) =>
      repository.path !== "" && repository.branch !== null && !repository.isDefaultBranch,
  );
}
