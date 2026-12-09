import { useActionHandler, type ActionDeclined, type ActionInvocation } from "@/actions";
import { getIsElectron } from "@/constants/platform";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { runBrowserEditorCommand } from "@/workspace/open-file-in-browser-editor";

const DECLINED: ActionDeclined = { handled: false };

/**
 * On a host with VS Code Web, show the VS Code tab and run VS Code's native twin
 * of a Paseo shortcut: Search files (Cmd+P) → Quick Open, Open project (Cmd+O)
 * → Open File. The app shell dispatches these first and falls back to Paseo's
 * own UI when they are declined.
 */
export function useEditorQuickOpenShortcut(input: {
  enabled: boolean;
  /** The host's VS Code Web URL; null disables the handler. Desktop only. */
  browserEditorUrl: string | null;
  workspaceDirectory: string | null;
  persistenceKey: string | null;
  workspaceTabs: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>;
  openWorkspaceTabFocused: (workspaceKey: string, target: WorkspaceTabTarget) => string | null;
  navigateToTabId: (tabId: string) => void;
}): void {
  const { browserEditorUrl, workspaceDirectory, persistenceKey } = input;
  useActionHandler(
    ["paseo/workspace.editor.quick-open", "paseo/workspace.editor.open-file"],
    ({ actionId }: ActionInvocation) => {
      if (!browserEditorUrl || !workspaceDirectory || !persistenceKey) return DECLINED;
      const ran = runBrowserEditorCommand({
        browserEditorUrl,
        workspaceDirectory,
        command: actionId === "paseo/workspace.editor.open-file" ? "openFile" : "quickOpen",
        workspaceKey: persistenceKey,
        workspaceTabs: input.workspaceTabs,
        openWorkspaceTabFocused: (target) => input.openWorkspaceTabFocused(persistenceKey, target),
        navigateToTabId: input.navigateToTabId,
      });
      return ran ? undefined : DECLINED;
    },
    {
      enabled:
        input.enabled &&
        getIsElectron() &&
        Boolean(browserEditorUrl && workspaceDirectory && persistenceKey),
    },
  );
}
