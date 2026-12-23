import { selectWorkspaceRepository } from "@/git/repository-context";
import {
  selectWorkingDiffBaseRef,
  selectWorkingDiffComparison,
  type WorkingDiffComparison,
} from "@/git/working-diff-comparison";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";

export interface OpenDiffTabInput {
  workspace: WorkspaceRef;
  workspaceRoot: string;
  /** Relative to the workspace directory; null is the workspace's own repository. */
  repositoryPath: string | null;
  /** Relative to that repository's root, as the diff rows name it. */
  path: string;
  comparison: WorkingDiffComparison;
  /** Null compares against the repository's default base. */
  baseRef: string | null;
  openTarget: (target: WorkspaceTabTarget) => void;
}

/**
 * Opens the Diff tab, or the one already open, at a file. The repository and the comparison are
 * workspace state every Changes and Diff pane follows, so they are set before the tab opens. The
 * new request id makes a second request for the same file scroll to it again.
 */
export function openDiffTab(input: OpenDiffTabInput): void {
  const { workspace, workspaceRoot, repositoryPath } = input;
  const { serverId, workspaceId } = workspace;
  selectWorkspaceRepository({ serverId, workspaceRoot, repositoryPath });
  const checkout = { serverId, workspaceId, cwd: workspaceRoot, repositoryPath };
  selectWorkingDiffComparison({ ...checkout, comparison: input.comparison });
  selectWorkingDiffBaseRef({ ...checkout, baseRef: input.baseRef });
  input.openTarget({
    kind: "working_diff",
    focusPath: input.path,
    focusRequestId: Date.now(),
  });
}
