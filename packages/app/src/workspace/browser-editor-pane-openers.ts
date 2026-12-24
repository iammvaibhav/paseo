import { createContext, useContext } from "react";
import type { WorkspaceFileLocation } from "@/workspace/file-open";

/** What a pane opens in VS Code Web instead of Paseo's own tabs. */
export interface BrowserEditorPaneOpeners {
  /** Opens a file in VS Code Web. False: the caller opens Paseo's own file tab. */
  tryOpenFile: (location: WorkspaceFileLocation) => boolean;
  /** VS Code Web's diff editor for a changed file, from the Changes tree. */
  openDiff: (filePath: string, baseRef: string | null) => void;
}

/**
 * The workspace's openers, provided once by the workspace shell (and carried into sheets) rather
 * than subscribed to by every pane. Panes outside a workspace shell open Paseo's own tabs.
 */
export const BrowserEditorPaneOpenersContext = createContext<BrowserEditorPaneOpeners | null>(null);

/** The enclosing workspace's VS Code Web openers, or null when Paseo opens its own tabs. */
export function usePaneBrowserEditorOpeners(): BrowserEditorPaneOpeners | null {
  return useContext(BrowserEditorPaneOpenersContext);
}
