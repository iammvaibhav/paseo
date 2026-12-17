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
  /** The host's workspace file; see ensureBrowserEditorInstance. */
  workspaceFile: string | null | undefined;
  workspaceTabs: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>;
  /** Opens (or focuses) a tab in this workspace and returns its tab id. */
  openWorkspaceTabFocused: (target: WorkspaceTabTarget) => string | null;
  navigateToTabId: (tabId: string) => void;
}): void {
  const { browserEditorUrl, workspaceDirectory, workspaceFile } = input;
  useActionHandler(
    ["paseo/workspace.editor.quick-open", "paseo/workspace.editor.open-file"],
    ({ actionId }: ActionInvocation) => {
      if (!browserEditorUrl || !workspaceDirectory) return DECLINED;
      const ran = runBrowserEditorCommand({
        browserEditorUrl,
        workspaceDirectory,
        workspaceFile,
        command: actionId === "paseo/workspace.editor.open-file" ? "openFile" : "quickOpen",
        workspaceTabs: input.workspaceTabs,
        openWorkspaceTabFocused: input.openWorkspaceTabFocused,
        navigateToTabId: input.navigateToTabId,
      });
      return ran ? undefined : DECLINED;
    },
    {
      enabled: input.enabled && getIsElectron() && Boolean(browserEditorUrl && workspaceDirectory),
    },
  );
}
