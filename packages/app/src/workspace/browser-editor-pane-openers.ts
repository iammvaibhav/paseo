import { createContext, useContext } from "react";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import type { BrowserEditorDiff } from "@/workspace/preload-browser-editor";

/** What a pane can open in VS Code Web. */
export interface BrowserEditorPaneOpeners {
  /**
   * Opens a file in VS Code Web when it is the default file opener. False: the caller opens
   * Paseo's own file tab.
   */
  tryOpenFile: (location: WorkspaceFileLocation) => boolean;
  /** VS Code Web's editor, whatever the default file opener. With a thread, that one is unfolded. */
  openFile: (location: WorkspaceFileLocation, threadId?: string) => void;
  /** VS Code Web's diff editor for a changed file, whatever the default file opener. */
  openDiff: (filePath: string, diff: BrowserEditorDiff) => void;
}

/**
 * The workspace's openers, provided once by the workspace shell (and carried into sheets) rather
 * than subscribed to by every pane. Panes outside a workspace shell open Paseo's own tabs.
 */
export const BrowserEditorPaneOpenersContext = createContext<BrowserEditorPaneOpeners | null>(null);

/** The enclosing workspace's VS Code Web openers, or null without VS Code Web. */
export function usePaneBrowserEditorOpeners(): BrowserEditorPaneOpeners | null {
  return useContext(BrowserEditorPaneOpenersContext);
}
