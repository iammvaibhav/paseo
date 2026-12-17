import { getIsElectron } from "@/constants/platform";
import type { FileOpener } from "@/hooks/use-settings/storage";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import { tryOpenFileInBrowserEditor } from "@/workspace/open-file-in-browser-editor";

export interface OpenFileWithDefaultOpenerInput {
  fileOpener: FileOpener;
  location: WorkspaceFileLocation;
  workspaceDirectory: string | null;
  browserEditorUrl: string | null;
  /** The host's workspace file; see ensureBrowserEditorInstance. */
  browserEditorWorkspaceFile: string | null | undefined;
  workspaceTabs: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>;
  openWorkspaceTabFocused: (target: WorkspaceTabTarget) => string | null;
  navigateToTabId: (tabId: string) => void;
  onError: (message: string) => void;
}

/**
 * Opens an ordinary file click in VS Code Web when the user chose it and the host has it
 * (desktop app only). Returns false when the caller should open Paseo's own file tab.
 */
export function tryOpenFileWithDefaultOpener(input: OpenFileWithDefaultOpenerInput): boolean {
  const browserEditorUrl = input.browserEditorUrl?.trim();
  if (
    !getIsElectron() ||
    input.fileOpener !== "vscode-web" ||
    !browserEditorUrl ||
    !input.workspaceDirectory
  ) {
    return false;
  }
  return tryOpenFileInBrowserEditor({
    browserEditorUrl,
    workspaceDirectory: input.workspaceDirectory,
    workspaceFile: input.browserEditorWorkspaceFile,
    location: input.location,
    workspaceTabs: input.workspaceTabs,
    openWorkspaceTabFocused: input.openWorkspaceTabFocused,
    navigateToTabId: input.navigateToTabId,
    onError: input.onError,
  });
}
