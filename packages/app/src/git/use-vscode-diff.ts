import type { DiffFileHeader } from "@/git/diff-snapshot";
import type { CheckoutStatusPayload } from "@/git/use-status-query";
import type { WorkingDiffComparison } from "@/git/working-diff-comparison/state";
import { useStableEvent } from "@/hooks/use-stable-event";
import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import { resolveWorktreeScope } from "@/workspace/file-open";
import type { BrowserEditorDiff } from "@/workspace/preload-browser-editor";

export interface VsCodeDiffInput {
  cwd: string;
  status: CheckoutStatusPayload | null;
  comparison: WorkingDiffComparison;
  baseRef: string | undefined;
  /** The base's display name. */
  baseLabel: string;
  /** The commit the pane's diff was computed from; null until it settles. */
  comparisonBaseSha: string | null;
  files: readonly DiffFileHeader[];
}

/** The VS Code request for a row of the Changes pane: the same file, versions, and repository. */
export function buildVsCodeDiffRequest(
  input: VsCodeDiffInput,
  path: string,
): { path: string; diff: BrowserEditorDiff } {
  const { cwd, status, comparison, baseRef, baseLabel, comparisonBaseSha, files } = input;
  const repo = resolveWorktreeScope({ cwd, checkoutStatus: status }).fileRoot;
  const uncommitted = comparison === "uncommitted";
  return {
    path: buildAbsoluteExplorerPath({ workspaceRoot: repo, entryPath: path }),
    diff: {
      comparison,
      baseRef: uncommitted ? null : (comparisonBaseSha ?? baseRef ?? null),
      baseLabel: uncommitted ? "HEAD" : baseLabel,
      repo,
      oldPath: files.find((file) => file.path === path)?.oldPath ?? null,
    },
  };
}

/** Opens a Changes row in VS Code Web. The callbacks stay stable, so the rows do not repaint. */
export function useVsCodeFileActions(
  input: VsCodeDiffInput & {
    onOpenDiff?: (path: string, diff: BrowserEditorDiff) => void;
    onOpenFile?: (path: string) => void;
  },
): { openDiff?: (path: string) => void; openFile?: (path: string) => void } {
  const openDiff = useStableEvent((path: string) => {
    const request = buildVsCodeDiffRequest(input, path);
    input.onOpenDiff?.(request.path, request.diff);
  });
  const openFile = useStableEvent((path: string) =>
    input.onOpenFile?.(buildVsCodeDiffRequest(input, path).path),
  );
  return {
    openDiff: input.onOpenDiff ? openDiff : undefined,
    openFile: input.onOpenFile ? openFile : undefined,
  };
}
