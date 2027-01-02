import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { usePanelStore } from "@/stores/panel-store";
import { openExplorerSidebarView, type ExplorerSidebarView } from "./explorer-sidebar";

/**
 * What the app's overlays (a phone's Explorer and agent list, the touch agent list) do when a
 * workspace is arranged. There is one of each, over whatever screen the user is on. `follow` moves
 * them so the change can be seen. `keep` leaves them as they are, for a workspace that is not the
 * one on screen.
 */
export type AppOverlays = "follow" | "keep";

/** Reveals the actual destination after placement and deduplication, including existing tabs. */
export function revealWorkspaceTab(
  workspaceKey: string,
  tabId: string | null,
  {
    overlays = "follow",
    explorerView,
  }: { overlays?: AppOverlays; explorerView?: ExplorerSidebarView } = {},
): string | null {
  if (!tabId) return null;
  const store = useWorkspaceLayoutStore.getState();
  const destination = store.getTabDestination(workspaceKey, tabId);
  // Opening a sheet already reveals it, preserving the surface underneath.
  if (!destination) return null;
  if (destination.kind === "sheet") return tabId;
  if (explorerView && destination.host === "explorer") {
    // A chat previously docked in Explorer would be covered by its own details.
    const mainPane = store.layoutByWorkspace[workspaceKey]?.focusedPaneId;
    if (mainPane) store.moveTabToPane(workspaceKey, tabId, mainPane);
  }
  store.focusTab(workspaceKey, tabId);
  if (overlays === "keep") return tabId;
  const panels = usePanelStore.getState();
  if (explorerView) {
    const isCompact = store.layoutMode === "compact";
    if (!isCompact) panels.showMobileAgent();
    openExplorerSidebarView({ workspaceKey, isCompact, view: explorerView });
  } else if (store.layoutMode === "compact" && destination.host === "explorer") {
    panels.showMobileFileExplorer();
  } else {
    panels.showMobileAgent();
  }
  return tabId;
}
