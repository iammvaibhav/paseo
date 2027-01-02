import { type PluginComposerPillItemProps, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { isInWorkspace, useArtifacts } from "./artifacts.js";

const LIST_PANEL = "open-artifacts/artifacts";

/**
 * "3 artifacts" above the composer. The Explorer has the Artifacts tab while the workspace has
 * artifacts, added in the background like the fleet Browser tab, so the reader's view stays.
 */
export function ArtifactsPill({ host, workspaceId }: PluginComposerPillItemProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const { data } = useArtifacts();
  const count = (data ?? []).filter((artifact) =>
    isInWorkspace(artifact, host.id, workspaceId),
  ).length;

  useEffect(() => {
    if (count === 0 || layout.get().tabs.some((tab) => tab.panelId === LIST_PANEL)) return;
    layout.open(
      { panelId: "artifacts" },
      { placement: { type: "explorer" }, intent: "background" },
    );
  }, [count, layout]);

  if (count === 0) return null;
  return (
    <ComposerPill
      icon="Shapes"
      label={count === 1 ? "1 artifact" : `${count} artifacts`}
      onPress={() => {
        layout.open({ panelId: "artifacts" }, { placement: { type: "explorer" } });
        layout.explorer.show();
      }}
    />
  );
}
