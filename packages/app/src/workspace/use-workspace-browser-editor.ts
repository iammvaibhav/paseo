// VS Code Web (code-server) bindings for the enclosing workspace: the background preload, VS Code's
// own shortcuts, the Open in editor entry, and the file and diff opens it takes over from panes.
import { useCallback, useMemo } from "react";
import { getIsElectron } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { useAppSettings } from "@/hooks/use-settings";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHosts } from "@/runtime/host-runtime";
import { useEditorQuickOpenShortcut } from "@/screens/workspace/use-editor-quick-open-shortcut";
import { getWorkspaceDirectory } from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { BrowserEditorPaneOpeners } from "@/workspace/browser-editor-pane-openers";
import { browserEditorWorkspaceFile } from "@/workspace/browser-editor-url";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { normalizeWorkspaceFileLocation, type WorkspaceFileLocation } from "@/workspace/file-open";
import {
  openBrowserEditorTab,
  tryOpenFileInBrowserEditor,
  type BrowserEditorTabActions,
} from "@/workspace/open-file-in-browser-editor";
import { tryOpenFileWithDefaultOpener } from "@/workspace/open-file-with-default-opener";
import {
  type BrowserEditorDiff,
  usePreloadBrowserEditor,
} from "@/workspace/preload-browser-editor";

/** The host's VS Code Web URL, the folder it opens, and the host's workspace file. */
function useBrowserEditorHost() {
  const { serverId, workspaceId } = useWorkspaceRef();
  const hosts = useHosts();
  const browserEditorUrl =
    hosts.find((host) => host.serverId === serverId)?.browserEditorUrl ?? null;
  const workspaceDirectory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));
  // Undefined until server_info says whether the host has one.
  const workspaceFile = useSessionStore((state) => {
    const serverInfo = state.sessions[serverId]?.serverInfo;
    return serverInfo ? browserEditorWorkspaceFile(serverInfo.homeDirectory) : undefined;
  });
  return { browserEditorUrl, workspaceDirectory, workspaceFile };
}

/** The tab callbacks the VS Code Web helpers take. Tabs are read when called, not on render. */
function useBrowserEditorTabActions(): () => BrowserEditorTabActions {
  const { key } = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  return useCallback(() => {
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[key];
    return {
      workspaceTabs: layout ? collectAllTabs(layout.root) : [],
      openWorkspaceTabFocused: (target: WorkspaceTabTarget) => commands.tabs.open(target),
      navigateToTabId: (tabId: string) => commands.tabs.reveal(tabId),
    };
  }, [key, commands]);
}

/**
 * Warms VS Code Web in the background for the focused workspace, moving its single tab away from
 * any retained inactive workspace and rooting it at this workspace's folder.
 */
export function usePreloadWorkspaceBrowserEditor(isFocused: boolean): void {
  const { key } = useWorkspaceRef();
  const { browserEditorUrl, workspaceDirectory, workspaceFile } = useBrowserEditorHost();
  usePreloadBrowserEditor({
    browserEditorUrl,
    workspaceDirectory,
    workspaceKey: key,
    workspaceFile,
    isActive: isFocused,
  });
}

/** Hands Search files and Open project to VS Code's Quick Open and Open File. */
export function useBrowserEditorShortcuts(enabled: boolean): void {
  const { settings } = useAppSettings();
  const { browserEditorUrl, workspaceDirectory, workspaceFile } = useBrowserEditorHost();
  const readTabActions = useBrowserEditorTabActions();
  useEditorQuickOpenShortcut({
    // Quick Open belongs to the file opener the user picked.
    enabled: enabled && settings.fileOpener === "vscode-web",
    browserEditorUrl,
    workspaceDirectory,
    workspaceFile,
    readTabActions,
  });
}

/** Reveals the host's VS Code Web tab on the workspace's folder, for the Open in editor menu. */
export function useOpenBrowserEditorTab(): () => void {
  const { browserEditorUrl, workspaceDirectory, workspaceFile } = useBrowserEditorHost();
  const tabActions = useBrowserEditorTabActions();
  return useStableEvent(() => {
    if (!browserEditorUrl || !workspaceDirectory) {
      return;
    }
    openBrowserEditorTab({ browserEditorUrl, workspaceDirectory, workspaceFile, ...tabActions() });
  });
}

/**
 * File and diff opens the workspace's panes hand to VS Code Web: desktop only, wherever the host
 * has it. Which of them a plain click uses follows the default file opener. Null otherwise, and
 * Paseo opens its own tabs.
 */
export function useBrowserEditorPaneOpeners(): BrowserEditorPaneOpeners | null {
  const { settings } = useAppSettings();
  const { browserEditorUrl, workspaceDirectory, workspaceFile } = useBrowserEditorHost();
  const tabActions = useBrowserEditorTabActions();
  const toast = useToast();
  const showError = useStableEvent((message: string) => {
    toast.error(message);
  });
  const tryOpenFile = useStableEvent((location: WorkspaceFileLocation) => {
    const normalized = normalizeWorkspaceFileLocation(location);
    if (!normalized) {
      return false;
    }
    return tryOpenFileWithDefaultOpener({
      fileOpener: settings.fileOpener,
      location: normalized,
      workspaceDirectory,
      browserEditorUrl,
      browserEditorWorkspaceFile: workspaceFile,
      ...tabActions(),
      onError: showError,
    });
  });
  const openInVsCode = useStableEvent(
    (
      requested: WorkspaceFileLocation,
      { diff, threadId }: { diff?: BrowserEditorDiff; threadId?: string } = {},
    ) => {
      const location = normalizeWorkspaceFileLocation(requested);
      if (!location || !browserEditorUrl || !workspaceDirectory) {
        return;
      }
      tryOpenFileInBrowserEditor({
        browserEditorUrl,
        workspaceDirectory,
        workspaceFile,
        location,
        diff,
        threadId,
        ...tabActions(),
        onError: showError,
      });
    },
  );
  const enabled = getIsElectron() && Boolean(browserEditorUrl) && Boolean(workspaceDirectory);
  return useMemo(
    () =>
      enabled
        ? {
            tryOpenFile,
            openFile: (location, threadId) => openInVsCode(location, { threadId }),
            openDiff: (filePath, diff) => openInVsCode({ path: filePath }, { diff }),
          }
        : null,
    [enabled, tryOpenFile, openInVsCode],
  );
}
