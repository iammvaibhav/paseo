import { sanitizeSelectedSubmoduleByCheckout } from "../explorer-submodule-memory";
import { z } from "zod";

export type MobilePanelView = "agent" | "agent-list" | "file-explorer";

export interface MobilePanelSelection {
  target: MobilePanelView;
  revision: number;
  /** True when motion must snap immediately without animating (e.g. uncoordinated back or layout drop). */
  immediate?: boolean;
  closingWorkspaceSidebar?: boolean;
}

export interface DesktopSidebarState {
  agentListOpen: boolean;
  focusModeEnabled: boolean;
}

export type SortOption = "name" | "modified" | "size";

export const DEFAULT_SIDEBAR_WIDTH = 320;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 600;

export const DEFAULT_TREE_RAIL_WIDTH = 260;
export const MIN_TREE_RAIL_WIDTH = 180;
export const MAX_TREE_RAIL_WIDTH = 600;

// Mission Control board rail (drag-resizable, persisted). Default matches the
// rail's historic hardcoded width; bounds keep the thread column readable.
export const DEFAULT_BOARD_RAIL_WIDTH = 300;
export const MIN_BOARD_RAIL_WIDTH = 240;
export const MAX_BOARD_RAIL_WIDTH = 480;

// Mission Control inspector (drag-resizable, persisted). Default matches the
// inspector's historic hardcoded width; bounds keep the thread column and the
// board rail readable.
export const DEFAULT_INSPECTOR_WIDTH = 400;
export const MIN_INSPECTOR_WIDTH = 280;
// No hard ceiling: inspector fills free space when the board is collapsed.
// Soft default only; clamp uses a large upper bound so drag is unbounded in practice.
export const MAX_INSPECTOR_WIDTH = 10_000;

export interface PanelLayoutInput {
  isCompact: boolean;
}

export type LeftSidebarPresentation = "overlay" | "dock" | "hidden";

export interface PanelCoreState {
  mobilePanel: MobilePanelSelection;
  desktop: DesktopSidebarState;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, value));
}

export function clampSidebarWidth(width: number): number {
  return clampNumber(width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
}

export function clampBoardRailWidth(width: number): number {
  return clampNumber(width, MIN_BOARD_RAIL_WIDTH, MAX_BOARD_RAIL_WIDTH);
}

export function clampInspectorWidth(width: number): number {
  return clampNumber(width, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH);
}

export function clampTreeRailWidth(width: number): number {
  return clampNumber(width, MIN_TREE_RAIL_WIDTH, MAX_TREE_RAIL_WIDTH);
}

// Keep the old pane inactive until the drawer reaches the center anchor. Reactivating
// its header and composer during the slide can pause Fabric animation commits.
export function selectPresentedMobilePanel(
  state: Pick<PanelCoreState, "mobilePanel">,
): MobilePanelView {
  return state.mobilePanel.closingWorkspaceSidebar ? "agent-list" : state.mobilePanel.target;
}
export function selectIsAgentListOpen(state: PanelCoreState, input: PanelLayoutInput): boolean {
  return input.isCompact
    ? selectPresentedMobilePanel(state) === "agent-list"
    : state.desktop.agentListOpen;
}

/**
 * The overlay explorer exists only on compact layouts. Wider layouts render the
 * explorer as workspace tabs — see `@/workspace-tabs/explorer-surface`.
 */
export function selectIsCompactFileExplorerOpen(state: PanelCoreState): boolean {
  return state.mobilePanel.target === "file-explorer";
}

export function setMobilePanelTarget(
  selection: MobilePanelSelection,
  target: MobilePanelView,
  options?: { immediate?: boolean },
): MobilePanelSelection {
  const immediate = options?.immediate ?? false;
  if (selection.target === target && !immediate) {
    return selection;
  }
  return {
    target,
    revision: selection.revision + 1,
    ...(immediate ? { immediate: true } : {}),
  };
}

/**
 * Only an overlay sidebar holds `agent-list`. A docked or hidden sidebar drops it, so
 * a stale target cannot resurface the overlay on the next collapse. Always invalidate in-flight
 * gestures, even when an opening swipe has not committed `agent-list` yet.
 */
export function dropOverlayAgentList(selection: MobilePanelSelection): MobilePanelSelection {
  return {
    target: selection.target === "agent-list" ? "agent" : selection.target,
    revision: selection.revision + 1,
    immediate: true,
  };
}

/**
 * Reconciles transient overlay targets against the solved shell placements in one atomic update.
 * Drops any overlay target whose region no longer presents as an overlay,
 * and bumps revision with `immediate: true` when leading loses overlay
 * eligibility so in-flight opening gestures are invalidated immediately.
 */
export function reconcileOverlayTarget(
  selection: MobilePanelSelection,
  input: {
    allowLeading: boolean;
    allowTrailing: boolean;
    invalidateLeadingGesture: boolean;
  },
): MobilePanelSelection {
  const dropLeading = !input.allowLeading && selection.target === "agent-list";
  const dropTrailing = !input.allowTrailing && selection.target === "file-explorer";
  const nextTarget: MobilePanelView = dropLeading || dropTrailing ? "agent" : selection.target;
  const mustInvalidate = input.invalidateLeadingGesture && !input.allowLeading;
  if (nextTarget === selection.target && !mustInvalidate) {
    return selection;
  }
  return {
    target: nextTarget,
    revision: selection.revision + 1,
    immediate: true,
  };
}

const ExplorerTabSchema = z.enum(["changes", "files", "pr"]);
const DesktopSidebarStorageSchema = z.strictObject({
  agentListOpen: z.boolean().optional(),
  focusModeEnabled: z.boolean().optional(),
  zoomed: z.boolean().optional(),
  focused: z.boolean().optional(),
  // Accepted only so migration can discard the former docked explorer sidebar.
  // The schema is strict and a parse failure drops the whole entry, so removing
  // this key outright would wipe every upgrading user's panel state.
  fileExplorerOpen: z.boolean().optional(),
});

export const PanelPersistedStateSchema = z.strictObject({
  mobileView: z.enum(["agent", "agent-list", "file-explorer"]).optional(),
  mobilePanel: z
    .strictObject({
      target: z.enum(["agent", "agent-list", "file-explorer"]),
      revision: z.number().int().nonnegative(),
    })
    .optional(),
  desktop: DesktopSidebarStorageSchema.optional(),
  explorerTab: ExplorerTabSchema.optional(),
  explorerTabByCheckout: z.record(z.string(), ExplorerTabSchema).optional(),
  selectedSubmoduleByCheckout: z.record(z.string(), z.unknown()).optional(),
  expandedPathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  // Accepted only so migration can discard the former per-file diff expansion state.
  diffExpandedPathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  diffCollapsedFoldersByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  collapsedFilePathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  sidebarWidth: z.number().optional(),
  // Accepted only so migration can discard the former docked explorer sidebar width.
  explorerWidth: z.number().optional(),
  explorerSortOption: z.enum(["name", "modified", "size"]).optional(),
  explorerShowHiddenFiles: z.boolean().optional(),
  explorerFilesSplitRatio: z.number().optional(),
  treeRailWidth: z.number().optional(),
  boardRailWidth: z.number().optional(),
  inspectorWidth: z.number().optional(),
  boardRailCollapsed: z.boolean().optional(),
  fileTreeVisible: z.boolean().optional(),
});

export function updatePanelPathCatalog(
  catalog: Record<string, string[]>,
  workspaceKey: string,
  paths: string[],
): Record<string, string[]> | undefined {
  const previous = catalog[workspaceKey];
  if (
    previous === paths ||
    (previous?.length === paths.length && paths.every((path, index) => path === previous[index]))
  ) {
    return undefined;
  }
  return { ...catalog, [workspaceKey]: paths };
}

type MigratablePanelState = Omit<
  z.infer<typeof PanelPersistedStateSchema>,
  "selectedSubmoduleByCheckout"
> & {
  selectedSubmoduleByCheckout?: Record<string, string>;
  boardRailWidth?: number;
  inspectorWidth?: number;
  boardRailCollapsed?: boolean;
};

function migratePanelDesktopFocusMode(state: MigratablePanelState): void {
  const desktop = state.desktop;
  if (!desktop) {
    return;
  }
  if ("zoomed" in desktop) {
    desktop.focusModeEnabled = desktop.zoomed;
    delete desktop.zoomed;
  }
  if ("focused" in desktop) {
    desktop.focusModeEnabled = desktop.focused;
    delete desktop.focused;
  }
  if (typeof desktop.focusModeEnabled !== "boolean") {
    desktop.focusModeEnabled = false;
  }
}

function migratePanelLayoutDimensions(state: MigratablePanelState, version: number): void {
  if (version < 6 || typeof state.sidebarWidth !== "number") {
    state.sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  }
  if (typeof state.boardRailWidth !== "number") {
    state.boardRailWidth = DEFAULT_BOARD_RAIL_WIDTH;
  }
  if (typeof state.inspectorWidth !== "number") {
    state.inspectorWidth = DEFAULT_INSPECTOR_WIDTH;
  }
  if (typeof state.boardRailCollapsed !== "boolean") {
    state.boardRailCollapsed = false;
  }
}

function migratePanelWorkspaceExpansionMaps(state: MigratablePanelState, version: number): void {
  if (
    version < 9 ||
    typeof state.expandedPathsByWorkspace !== "object" ||
    !state.expandedPathsByWorkspace
  ) {
    state.expandedPathsByWorkspace = {};
  }
  delete state.diffExpandedPathsByWorkspace;
  if (
    version < 12 ||
    typeof state.diffCollapsedFoldersByWorkspace !== "object" ||
    !state.diffCollapsedFoldersByWorkspace
  ) {
    state.diffCollapsedFoldersByWorkspace = {};
  }
  if (
    typeof state.collapsedFilePathsByWorkspace !== "object" ||
    !state.collapsedFilePathsByWorkspace
  ) {
    state.collapsedFilePathsByWorkspace = {};
  }
}

// v16 narrowed the rail. Existing installs almost all carry the old 320 default,
// so the reset is what makes the narrower rail visible to anyone but a new user.
function migrateTreeRailWidth(state: MigratablePanelState, version: number): void {
  if (version < 16 || typeof state.treeRailWidth !== "number") {
    delete state.explorerFilesSplitRatio;
    state.treeRailWidth = DEFAULT_TREE_RAIL_WIDTH;
    return;
  }
  state.treeRailWidth = clampTreeRailWidth(state.treeRailWidth);
}

export function migratePanelState(persistedState: unknown, version: number): MigratablePanelState {
  const result = PanelPersistedStateSchema.safeParse(persistedState);
  const rawState = (result.success ? result.data : {}) as z.infer<typeof PanelPersistedStateSchema>;
  const state: MigratablePanelState = {
    ...rawState,
    selectedSubmoduleByCheckout: sanitizeSelectedSubmoduleByCheckout(
      rawState.selectedSubmoduleByCheckout,
    ),
  };

  // The docked explorer sidebar is gone; wider layouts render the explorer as
  // workspace tabs. Left behind, `fileExplorerOpen` kept drawing a sidebar that
  // nothing could close.
  delete state.explorerWidth;
  if (state.desktop) {
    delete state.desktop.fileExplorerOpen;
  }
  delete state.explorerTab;
  delete state.explorerTabByCheckout;
  if (version < 8) {
    migratePanelDesktopFocusMode(state);
  }
  migratePanelLayoutDimensions(state, version);
  migratePanelWorkspaceExpansionMaps(state, version);

  if (typeof state.explorerShowHiddenFiles !== "boolean") {
    state.explorerShowHiddenFiles = true;
  }
  migrateTreeRailWidth(state, version);
  if (typeof state.fileTreeVisible !== "boolean") {
    state.fileTreeVisible = true;
  }
  if (version < 12) {
    // Compact panel position is transient UI state. Cold starts always begin
    // at content, regardless of what an older version persisted.
    delete state.mobileView;
    delete state.mobilePanel;
  }

  return state;
}
