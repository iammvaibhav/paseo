import type { MessageSelectionMenuProps } from "./message-selection-menu";

/** The web has the start button, the browser's own menu and a shortcut. */
export function MessageSelectionMenu({ children }: MessageSelectionMenuProps) {
  return children(undefined);
}
