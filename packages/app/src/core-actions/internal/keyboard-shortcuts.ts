import { useEffect } from "react";
import { useActionRegistry } from "@/actions";
import { isWeb } from "@/constants/platform";
import { resolveKeyboardFocusScope } from "@/keyboard/focus-scope";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { getDisplayPlatform, type KeyboardInputEvent, useKeybindings } from "@/keyboard";
import { useKeyboardShortcuts } from "@/keyboard/use-shortcuts";
import {
  cancelWorkspaceSwitcherIfPending,
  handleWorkspaceSwitcherBlur,
  handleWorkspaceSwitcherKeyUp,
} from "@/workspace-switcher";
import { trackRightCommand } from "./right-command";
import { getWorkspaceIndexJumpModifierKey } from "./workspace-keys";

const SIDEBAR_ACTION_PREFIX = "paseo.sidebar.";

function isEscape(event: KeyboardInputEvent): boolean {
  return event.key === "Escape" || event.code === "Escape";
}

/**
 * Runs the app's keyboard shortcuts with the core actions' key policy: Escape
 * cancels a pending workspace switch, the switcher commits on modifier release,
 * and a sidebar shortcut leaves focus mode.
 */
export function useCoreKeyboardShortcuts(input: {
  enabled: boolean;
  isMobile: boolean;
  isWorkspaceFocusModeEnabled: boolean;
  exitFocusMode: () => void;
}): void {
  const bindings = useKeybindings();
  const actions = useActionRegistry();
  useEffect(() => {
    if (!isWeb || !input.enabled || !getDisplayPlatform().isMac) return;
    const command = trackRightCommand();
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    window.addEventListener("keydown", command.down, capture);
    window.addEventListener("pointerdown", command.cancel, capture);
    window.addEventListener("blur", command.cancel, { signal: controller.signal });
    document.addEventListener("visibilitychange", command.cancel, capture);
    window.addEventListener(
      "keyup",
      (event) => {
        if (!command.up(event)) return;
        const { commandCenterOpen, capturingShortcut } = useKeyboardShortcutsStore.getState();
        if (capturingShortcut || commandCenterOpen) return;
        if (resolveKeyboardFocusScope({ target: event.target, commandCenterOpen }) !== "other")
          return;
        // Tab's handlers check the live selection and the active pane.
        actions.dispatch("paseo.thread.start-offered");
      },
      capture,
    );
    return () => controller.abort();
  }, [actions, input.enabled]);
  useKeyboardShortcuts({
    enabled: input.enabled,
    isMobile: input.isMobile,
    // Only the modifier that performs the workspace-index jump on this runtime
    // reveals the sidebar number badges. `null` when the user unassigned or
    // rebound the jump, so the badges never appear.
    badgeModifierKey: getWorkspaceIndexJumpModifierKey(getDisplayPlatform(), bindings),
    claimKeyDown: (event) => isEscape(event) && cancelWorkspaceSwitcherIfPending(),
    keyUp: handleWorkspaceSwitcherKeyUp,
    blur: handleWorkspaceSwitcherBlur,
    handled: (result) => {
      if (
        input.isWorkspaceFocusModeEnabled &&
        result.binding?.actionId.startsWith(SIDEBAR_ACTION_PREFIX)
      ) {
        input.exitFocusMode();
      }
    },
  });
}
