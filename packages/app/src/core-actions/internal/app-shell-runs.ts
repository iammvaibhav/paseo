import type { ActionDeclined, ActionHandler } from "@/actions";
import { COMMAND_CENTER_FILES_SUBLIST_ID } from "@/command-center/sublist";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import {
  buildNewWorkspaceRoute,
  buildSettingsRoute,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";
import {
  getRelativeSidebarShortcutTarget,
  type SidebarShortcutWorkspaceTarget,
} from "@/utils/sidebar-shortcuts";
import type { TabHistoryMode } from "@/workspace-tabs/tab-history-navigation";

const DECLINED: ActionDeclined = { handled: false };

/** The core actions the app shell runs. Every other core action runs only in a mounted surface. */
export const APP_SHELL_ACTION_IDS = [
  "paseo/project.open",
  "paseo/settings.toggle",
  "paseo/command-center.toggle",
  "paseo/command-center.files",
  "paseo/command-center.archived",
  "paseo/shortcuts-dialog.toggle",
  "paseo/theme.cycle",
  "paseo/sidebar.toggle.left",
  "paseo/sidebar.toggle.both",
  "paseo/workspace.navigate.index",
  "paseo/workspace.previous",
  "paseo/workspace.next",
  "paseo/workspace.switcher.next",
  "paseo/workspace.switcher.previous",
  "paseo/tab.history.back",
  "paseo/tab.history.forward",
  "paseo/tab.recent.next",
  "paseo/tab.recent.previous",
] as const;

export type AppShellActionId = (typeof APP_SHELL_ACTION_IDS)[number];

/** The app shell's `run` for each action it owns. */
export type AppShellRuns = Readonly<Record<AppShellActionId, ActionHandler>>;

/** What the app shell's actions act on: the route, navigation, and the shell's own toggles. */
export interface AppShell {
  pathname(): string;
  isMobile(): boolean;
  router: {
    push(route: string): void;
    replace(route: string): void;
    back(): void;
  };
  /** The workspace navigation last selected, which can be ahead of the route. */
  selectedWorkspace(): SidebarShortcutWorkspaceTarget | null;
  navigateToWorkspace(target: SidebarShortcutWorkspaceTarget): void;
  /** Returns whether there was a workspace to go back to. */
  navigateToLastWorkspace(): boolean;
  /** Returns whether the switcher took the step. */
  cycleWorkspaceSwitcher(delta: 1 | -1): boolean;
  /**
   * "history" steps back (-1) / forward (1) through every tab focused this session; "recent" shows
   * the most (1) / least (-1) recently used other tab. Returns whether there was a tab to show.
   */
  navigateTabHistory(mode: TabHistoryMode, delta: 1 | -1): boolean;
  openProjectPicker(): void;
  toggleAgentList(): void;
  cycleTheme(): void;
  dispatch(actionId: string): boolean;
}

/**
 * The app shell's `run` for the core actions no screen owns: navigation,
 * global toggles, and the fallbacks a focused workspace declines.
 */
export function createAppShellRuns(shell: AppShell): AppShellRuns {
  function sidebarTargets(): readonly SidebarShortcutWorkspaceTarget[] {
    return useKeyboardShortcutsStore.getState().sidebarShortcutWorkspaceTargets;
  }

  function jumpTo(target: SidebarShortcutWorkspaceTarget | null): void | ActionDeclined {
    if (!target) return DECLINED;
    shell.navigateToWorkspace({ serverId: target.serverId, workspaceId: target.workspaceId });
  }

  function jumpRelative(delta: 1 | -1): void | ActionDeclined {
    const targets = sidebarTargets();
    if (targets.length === 0) return DECLINED;
    const current =
      shell.selectedWorkspace() ?? parseHostWorkspaceRouteFromPathname(shell.pathname());
    return jumpTo(
      getRelativeSidebarShortcutTarget({
        targets,
        currentTarget: current
          ? { serverId: current.serverId, workspaceId: current.workspaceId }
          : null,
        delta,
      }),
    );
  }

  function cycleSwitcher(delta: 1 | -1): void | ActionDeclined {
    return shell.cycleWorkspaceSwitcher(delta) ? undefined : DECLINED;
  }

  function showTab(mode: TabHistoryMode, delta: 1 | -1): void | ActionDeclined {
    return shell.navigateTabHistory(mode, delta) ? undefined : DECLINED;
  }

  return {
    "paseo/project.open": () => {
      // A host with VS Code Web takes Open project into VS Code's Open File.
      if (
        parseHostWorkspaceRouteFromPathname(shell.pathname()) &&
        shell.dispatch("paseo/workspace.editor.open-file")
      ) {
        return;
      }
      shell.openProjectPicker();
    },
    "paseo/settings.toggle": () => {
      if (!shell.pathname().startsWith("/settings")) {
        shell.router.push(buildSettingsRoute());
      } else if (!shell.isMobile()) {
        returnFromSettings(shell);
      } else {
        shell.router.back();
      }
    },
    "paseo/command-center.toggle": () => {
      const store = useKeyboardShortcutsStore.getState();
      store.setCommandCenterOpen(!store.commandCenterOpen);
    },
    "paseo/command-center.files": () => {
      if (!parseHostWorkspaceRouteFromPathname(shell.pathname())) {
        return shell.dispatch("paseo/workspace.project.pick") ? undefined : DECLINED;
      }
      // A host with VS Code Web takes Search files into VS Code's Quick Open.
      if (shell.dispatch("paseo/workspace.editor.quick-open")) return;
      useKeyboardShortcutsStore
        .getState()
        .setCommandCenterOpen(true, { sublistId: COMMAND_CENTER_FILES_SUBLIST_ID });
    },
    "paseo/command-center.archived": () => {
      useKeyboardShortcutsStore.getState().showCommandCenterTab("archived");
    },
    "paseo/shortcuts-dialog.toggle": () => {
      const store = useKeyboardShortcutsStore.getState();
      store.setShortcutsDialogOpen(!store.shortcutsDialogOpen);
    },
    "paseo/theme.cycle": () => shell.cycleTheme(),
    // A focused workspace takes both sidebars first; elsewhere only the agent list exists.
    "paseo/sidebar.toggle.left": () => shell.toggleAgentList(),
    "paseo/sidebar.toggle.both": () => shell.toggleAgentList(),
    "paseo/workspace.navigate.index": ({ index }) => {
      if (index === undefined) return DECLINED;
      return jumpTo(sidebarTargets()[index - 1] ?? null);
    },
    "paseo/workspace.previous": () => jumpRelative(-1),
    "paseo/workspace.next": () => jumpRelative(1),
    "paseo/workspace.switcher.next": () => cycleSwitcher(1),
    "paseo/workspace.switcher.previous": () => cycleSwitcher(-1),
    "paseo/tab.history.back": () => showTab("history", -1),
    "paseo/tab.history.forward": () => showTab("history", 1),
    "paseo/tab.recent.next": () => showTab("recent", 1),
    "paseo/tab.recent.previous": () => showTab("recent", -1),
  };
}

/** Leaves Settings for the workspace it was opened from, or the new workspace screen. */
export function returnFromSettings(shell: Pick<AppShell, "navigateToLastWorkspace" | "router">) {
  if (!shell.navigateToLastWorkspace()) {
    shell.router.replace(buildNewWorkspaceRoute());
  }
}
