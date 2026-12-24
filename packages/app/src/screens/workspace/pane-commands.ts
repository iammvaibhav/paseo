import type { PaneCommands } from "@/panels/pane-context";
import { paneLocalPlacement } from "@/stores/workspace-layout-store";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";
import type { BrowserEditorPaneOpeners } from "@/workspace/browser-editor-pane-openers";

export interface PaneCommandsInput {
  model: Pick<WorkspaceScreenModel, "commands" | "dialogs">;
  tabId: string;
  paneId: string | null;
  /** What the tab opens goes to its own pane, which takes focus, rather than the focused one. */
  focusPaneBeforeOpen: boolean;
  canOpenToSide: boolean;
  closeCurrentTab: () => void;
  /** VS Code Web's openers. Plain file opens go there when it is the default file opener. */
  browserEditor?: BrowserEditorPaneOpeners | null;
}

/** Binds the workspace's commands to one pane tab. */
export function createPaneCommands({
  model,
  tabId,
  paneId,
  focusPaneBeforeOpen,
  canOpenToSide,
  closeCurrentTab,
  browserEditor,
}: PaneCommandsInput): PaneCommands {
  const { commands, dialogs } = model;
  return {
    openTab(target) {
      const openedTabId = commands.tabs.open(target, {
        parentTabId: tabId,
        placement: paneLocalPlacement(focusPaneBeforeOpen ? paneId : null),
      });
      if (openedTabId) {
        commands.tabs.reveal(openedTabId);
      }
    },
    openPreferredTarget: commands.tabs.openPreview,
    openTargetToSide: canOpenToSide
      ? (target) => commands.tabs.openBeside(target, tabId)
      : undefined,
    closeCurrentTab,
    retargetCurrentTab(target) {
      commands.tabs.replace(tabId, target);
    },
    setCurrentTabState(state) {
      commands.tabs.setState(tabId, state);
    },
    openFileInWorkspace(request) {
      if (request.disposition !== "side" && browserEditor) {
        if (focusPaneBeforeOpen && paneId) {
          commands.panes.focus(paneId);
        }
        if (browserEditor.tryOpenFile(request.location)) {
          return;
        }
      }
      commands.files.openFromPane({
        request,
        paneId,
        parentTabId: tabId,
        focusPaneBeforeOpen,
      });
    },
    ...(browserEditor
      ? {
          openDiffInBrowserEditor: browserEditor.openDiff,
          openFileInBrowserEditor: browserEditor.openFile,
        }
      : {}),
    openImportSheet: dialogs.openImportSheet,
  };
}
