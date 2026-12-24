import { getIsElectron } from "@/constants/platform";
import { createWorkspaceBrowser, getBrowserRecord } from "@/desktop/browser/store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { resolveWorkspaceFilePaths, type WorkspaceFileLocation } from "@/workspace/file-open";
import {
  type BrowserEditorCommand,
  type BrowserEditorInstance,
  ensureBrowserEditorInstance,
  openInBrowserEditor,
  runInBrowserEditor,
} from "@/workspace/preload-browser-editor";

export interface BrowserEditorTabActions {
  workspaceTabs: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>;
  openWorkspaceTabFocused: (target: WorkspaceTabTarget) => string | null;
  navigateToTabId: (tabId: string) => void;
}

interface BrowserEditorHost {
  browserEditorUrl: string;
  workspaceDirectory: string;
  /** The host's workspace file; see ensureBrowserEditorInstance. */
  workspaceFile: string | null | undefined;
}

export type OpenBrowserEditorTabInput = BrowserEditorTabActions & BrowserEditorHost;

export interface OpenFileInBrowserEditorInput extends BrowserEditorTabActions, BrowserEditorHost {
  location: WorkspaceFileLocation;
  /** `diff` opens VS Code's diff editor for the file instead of the file. */
  mode?: "file" | "diff";
  /** Diff left side. Null/absent diffs the working tree against HEAD. */
  baseRef?: string | null;
  /** Shows a failed open to the user. */
  onError: (message: string) => void;
}

function ensureInstance(input: BrowserEditorHost): BrowserEditorInstance | null {
  return ensureBrowserEditorInstance({
    browserEditorUrl: input.browserEditorUrl,
    folder: input.workspaceDirectory,
    workspaceFile: input.workspaceFile,
  });
}

/**
 * Reveal the host's single persistent VS Code Web tab on the workspace's folder. Adopts the
 * warm webview so it appears instantly; reopening after close reuses the same
 * instance (no reload). Returns true when handled.
 */
export function openBrowserEditorTab(input: OpenBrowserEditorTabInput): boolean {
  if (!getIsElectron()) {
    return false;
  }
  const instance = ensureInstance(input);
  if (!instance) {
    return false;
  }
  revealBrowserEditor(instance, input);
  return true;
}

/**
 * Open a file or folder in the host's VS Code Web (code-server) browser tab: a
 * workspace path, any absolute host path, or a `~/…` path (the bridge expands
 * `~` on the host). Folders are revealed in VS Code's Explorer. Returns true when
 * handled; false when the caller should use the default in-app file tab.
 */
export function tryOpenFileInBrowserEditor(input: OpenFileInBrowserEditorInput): boolean {
  if (!getIsElectron()) {
    return false;
  }

  const path = input.location.path.trim();
  const isHomePath = path === "~" || path.startsWith("~/");
  const absolutePath = isHomePath
    ? path
    : resolveWorkspaceFilePaths({ path, workspaceRoot: input.workspaceDirectory })?.absolutePath;
  if (!absolutePath) {
    return false;
  }

  const instance = ensureInstance(input);
  if (!instance) {
    return false;
  }
  revealBrowserEditor(instance, input);
  openInBrowserEditor(
    instance,
    {
      path: absolutePath,
      line: input.location.lineStart ?? null,
      column: 1,
      mode: input.mode ?? "file",
      baseRef: input.baseRef ?? null,
      folder: input.workspaceDirectory,
    },
    input.onError,
  );
  return true;
}

/**
 * Show the host's VS Code tab, focus it, and run a VS Code command in it (Quick
 * Open, the Open File path browser). Returns true when handled.
 */
export function runBrowserEditorCommand(
  input: BrowserEditorTabActions & BrowserEditorHost & { command: BrowserEditorCommand },
): boolean {
  if (!getIsElectron()) {
    return false;
  }
  const instance = ensureInstance(input);
  if (!instance) {
    return false;
  }
  revealBrowserEditor(instance, input);
  runInBrowserEditor(instance, input.command, input.workspaceDirectory);
  return true;
}

/**
 * Ensure a store record + open/focused tab exist for the persistent instance's
 * `browserId`. When the tab was closed the webview is still parked, so opening a
 * tab for the same id re-adopts it (no reload).
 */
function revealBrowserEditor(
  instance: BrowserEditorInstance,
  actions: BrowserEditorTabActions,
): void {
  if (!getBrowserRecord(instance.browserId)) {
    createWorkspaceBrowser({
      browserId: instance.browserId,
      initialUrl: instance.url,
      chrome: "embedded",
    });
  }

  const openTab = actions.workspaceTabs.find(
    (tab) => tab.target.kind === "browser" && tab.target.browserId === instance.browserId,
  );
  if (openTab) {
    actions.navigateToTabId(openTab.tabId);
    return;
  }

  const tabId = actions.openWorkspaceTabFocused({ kind: "browser", browserId: instance.browserId });
  if (tabId) {
    actions.navigateToTabId(tabId);
  }
}
