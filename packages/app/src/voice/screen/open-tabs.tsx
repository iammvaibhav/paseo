import { useEffect } from "react";
import { useVoiceOptional } from "@/contexts/voice-context";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { WorkspaceTabPresentationResolver } from "@/screens/workspace/workspace-tab-presentation";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { WorkspaceRef } from "@/workspace/ref";
import type { TabCandidate } from "./match";

interface OpenTabs {
  /** The host the workspace is on. */
  serverId: string;
  /** The pane in use, left to right as on screen. */
  pane: TabCandidate[];
  /** Tabs in the other panes of the workspace. */
  others: TabCandidate[];
  activeTabId: string | null;
  agentIdByTab: ReadonlyMap<string, string>;
  reveal(tabId: string): void;
}

interface Screen {
  workspace: WorkspaceRef;
  focusedPane: WorkspacePaneState;
  tabs: readonly WorkspaceTabDescriptor[];
  reveal(tabId: string): void;
}

const KIND_WORDS: Record<string, readonly string[]> = {
  agent: ["agent"],
  provider_subagent: ["subagent"],
  terminal: ["terminal", "shell"],
  browser: ["browser"],
  fleet_browser: ["browser"],
  working_diff: ["diff", "changes"],
  commit_diff: ["diff", "commit"],
  changes_tree: ["changes", "diff"],
  files: ["files", "explorer"],
  file: ["file"],
  pull_request: ["pull", "request", "pr"],
  setup: ["setup"],
  draft: ["draft", "new"],
  new_tab: ["new"],
};

/** The workspace on screen; null on a screen that shows none. */
let screen: Screen | null = null;
/** The names on the tabs, by tab id. Only panels know them, through hooks. */
const nameByTabId = new Map<string, string>();

function candidateOf(tab: WorkspaceTabDescriptor): TabCandidate {
  const { target } = tab;
  const words =
    target.kind === "plugin"
      ? `${target.pluginId} ${target.panelId}`.split(/[^a-z0-9]+/i)
      : (KIND_WORDS[target.kind] ?? [target.kind]);
  const kind = target.kind === "plugin" ? target.panelId : target.kind.replaceAll("_", " ");
  return { tabId: tab.tabId, name: nameByTabId.get(tab.tabId) ?? kind, kind, words };
}

export function readOpenTabs(): OpenTabs | null {
  if (!screen) return null;
  const { workspace, focusedPane, tabs, reveal } = screen;
  const inPane = focusedPane.tabs.map((tab) => tab.descriptor);
  const paneIds = new Set(inPane.map((tab) => tab.tabId));
  return {
    serverId: workspace.serverId,
    pane: inPane.map(candidateOf),
    others: tabs.filter((tab) => !paneIds.has(tab.tabId)).map(candidateOf),
    activeTabId: focusedPane.activeTabId,
    agentIdByTab: new Map(
      tabs.flatMap((tab) =>
        tab.target.kind === "agent" ? [[tab.tabId, tab.target.agentId] as const] : [],
      ),
    ),
    reveal,
  };
}

function TabName({ tabId, name }: { tabId: string; name: string }) {
  useEffect(() => {
    nameByTabId.set(tabId, name);
    return () => {
      nameByTabId.delete(tabId);
    };
  }, [name, tabId]);
  return null;
}

/** During a live call, keeps what the voice may switch between. Draws nothing. */
export function VoiceOpenTabs(props: Screen) {
  const isOnCall = useVoiceOptional()?.liveStatus != null;
  return isOnCall ? <OpenTabsOnCall {...props} /> : null;
}

function OpenTabsOnCall(props: Screen) {
  const { workspace, focusedPane, tabs, reveal } = props;
  useEffect(() => {
    const shown = { workspace, focusedPane, tabs, reveal };
    screen = shown;
    return () => {
      if (screen === shown) screen = null;
    };
  }, [focusedPane, reveal, tabs, workspace]);
  return tabs.map((tab) => (
    <WorkspaceTabPresentationResolver key={tab.tabId} tab={tab} workspace={workspace}>
      {({ label }) => <TabName tabId={tab.tabId} name={label} />}
    </WorkspaceTabPresentationResolver>
  ));
}
