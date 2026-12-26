import { useCallback } from "react";
import { usePathname } from "expo-router";
import { useActionHandler, useActionScope } from "@/actions";
import { useAgentGridStore } from "@/screens/mission-control/agent-grid/store";
import { useMissionControlActive } from "@/screens/mission-control/focus-context";

/** New workspace (Cmd+N on Mac, Ctrl+N elsewhere), which the grid turns into a draft tile. */
export const GRID_NEW_AGENT_ACTION_ID = "paseo/workspace.new";

/**
 * The grid's action scope. A scoped handler runs before the app's unscoped New workspace
 * handler, so the grid takes the shortcut while its view is open.
 */
export const GRID_NEW_AGENT_SCOPE = "paseo/mission-control.grid";

export interface UseGridNewAgentActionOptions {
  /**
   * Explicit override for whether the grid view is open.
   * If omitted, checks whether view is "grid" in useAgentGridStore.
   */
  isGridView?: boolean;
  /**
   * Explicit override for whether Mission Control is active.
   * If omitted, derives from MissionControlActiveContext and route pathname.
   */
  isFocused?: boolean;
  /**
   * Explicit override to enable or disable the handler.
   */
  enabled?: boolean;
  /**
   * Optional custom handler to run when creating a draft.
   */
  onNewAgent?: () => void;
}

/**
 * Intercepts Cmd+N (Mac) / Ctrl+N (non-Mac) when Mission Control is active and
 * grid view is open. Opens a draft tile in the grid instead of navigating to
 * the new workspace screen.
 *
 * If a draft tile is already open, prevents duplicate draft creation and
 * still consumes the action to prevent workspace navigation.
 *
 * Outside grid view or when Mission Control is inactive, leaves the action
 * to the global New workspace handler.
 */
export function useGridNewAgentAction(options?: UseGridNewAgentActionOptions): void {
  const contextActive = useMissionControlActive();
  const pathname = usePathname();
  const gridView = useAgentGridStore((state) => state.view);

  const isMissionControlRoute =
    typeof pathname === "string" && pathname.includes("/mission-control");

  // Derive focus: explicit prop > context active + route match (or fallback in tests without pathname)
  const resolvedIsFocused =
    options?.isFocused ?? (contextActive && (isMissionControlRoute || !pathname));

  // Derive grid view: explicit prop > zustand store view
  const resolvedIsGridView = options?.isGridView ?? gridView === "grid";

  // Master enabled gate
  const isEnabled = options?.enabled ?? (resolvedIsFocused && resolvedIsGridView);

  const handle = useCallback(() => {
    const store = useAgentGridStore.getState();

    // No duplicate draft if one is already open: consume the action without overwriting
    if (store.draft !== null) {
      return;
    }

    if (options?.onNewAgent) {
      options.onNewAgent();
      return;
    }

    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `draft-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    store.setDraft({
      id,
      serverId: null,
      workspaceId: null,
      projectKey: null,
    });
  }, [options]);

  const isActive = useCallback(() => {
    if (options?.enabled !== undefined) {
      return options.enabled;
    }
    const focused = options?.isFocused ?? (contextActive && (isMissionControlRoute || !pathname));
    if (!focused) {
      return false;
    }
    return options?.isGridView ?? useAgentGridStore.getState().view === "grid";
  }, [contextActive, isMissionControlRoute, options, pathname]);

  const scope = useActionScope(GRID_NEW_AGENT_SCOPE, { active: isEnabled });
  useActionHandler(GRID_NEW_AGENT_ACTION_ID, handle, { enabled: isActive, scope });
}
