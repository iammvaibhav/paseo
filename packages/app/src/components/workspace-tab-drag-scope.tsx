import { useToast } from "@/contexts/toast-context";
import { useSessionStore } from "@/stores/session-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useAgentTabDropTracking } from "@/workspace-tabs/use-agent-tab-drop";
import {
  buildMoveAgentTabMessages,
  describeMoveAgentTabResult,
  moveAgentTabToExistingWorkspace,
  sessionFromStore,
} from "@/workspace-tabs/move-agent-tab";

import { isWeb } from "@/constants/platform";
import { useTranslation } from "react-i18next";
import { useDragRuntime } from "@/dnd";
import { useCallback, useMemo, useEffect, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStableEvent } from "@/hooks/use-stable-event";
import { panelTargetSupportsHost } from "@/plugins/workspace-panels/locations";
import { getWorkspacePaneDescriptors } from "@/screens/workspace/workspace-pane-state";
import {
  collectAllPanes,
  createWorkspaceLayoutWithExplorerSidebar,
  type SplitPane,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import type { SplitDropZonePosition } from "./split-drop-position";
import {
  WorkspaceTabDragContext,
  type WorkspaceTabDragCapabilities,
  type WorkspaceTabDropKind,
  type WorkspaceTabPayload,
} from "./workspace-tab-drag-context";
import { WorkspaceTabDragGhost } from "./workspace-tab-drag-ghost";
import { acceptsWorkspaceTabDrop } from "./workspace-tab-drag-policy";

export interface WorkspaceTabDragScopeInput {
  layout: WorkspaceLayout | null;
  explorerSidebarPaneId: string | null;
  allowCrossPane: boolean;
  workspace: WorkspaceRef;
  uiTabs: WorkspaceTab[];
  onMoveTabToPane: (tabId: string, paneId: string) => void;
  onReorderTabsInPane: (paneId: string, tabIds: string[]) => void;
  onSplitPane: (input: {
    tabId: string;
    targetPaneId: string;
    position: "left" | "right" | "top" | "bottom";
  }) => void;
}

export interface WorkspaceTabDragScopeProps extends WorkspaceTabDragScopeInput {
  children: ReactNode;
}

const EMPTY_LAYOUT = createWorkspaceLayoutWithExplorerSidebar();

function findPane(layout: WorkspaceLayout | null, paneId: string): SplitPane | null {
  for (const pane of collectAllPanes((layout ?? EMPTY_LAYOUT).root)) {
    if (pane.id === paneId) return pane;
  }
  return null;
}

export function canAcceptWorkspaceTabDrop(
  context: Pick<
    WorkspaceTabDragScopeInput,
    "allowCrossPane" | "explorerSidebarPaneId" | "workspace" | "uiTabs"
  >,
  payload: WorkspaceTabPayload,
  targetPaneId: string,
  kind: WorkspaceTabDropKind,
): boolean {
  if (
    !acceptsWorkspaceTabDrop(context.allowCrossPane, payload.paneId, {
      kind,
      paneId: targetPaneId,
    })
  ) {
    return false;
  }
  const activeTab = context.uiTabs.find((tab) => tab.tabId === payload.tabId) ?? null;
  const destinationHost = targetPaneId === context.explorerSidebarPaneId ? "explorer" : "main";
  return Boolean(
    activeTab &&
    panelTargetSupportsHost(context.workspace.serverId, activeTab.target, destinationHost),
  );
}

export function applyWorkspaceTabStripDrop(
  context: WorkspaceTabDragScopeInput,
  payload: WorkspaceTabPayload,
  targetPaneId: string,
  insertionIndex: number,
): void {
  if (!canAcceptWorkspaceTabDrop(context, payload, targetPaneId, "tab-strip")) {
    return;
  }
  const targetPane = findPane(context.layout, targetPaneId);
  if (!targetPane) {
    return;
  }
  const targetTabs = getWorkspacePaneDescriptors({ pane: targetPane, tabs: context.uiTabs });
  const nextTargetTabIds = targetTabs.map((tab) => tab.tabId).filter((id) => id !== payload.tabId);
  const clampedIndex = Math.max(0, Math.min(nextTargetTabIds.length, insertionIndex));
  nextTargetTabIds.splice(clampedIndex, 0, payload.tabId);

  if (payload.paneId !== targetPaneId) {
    context.onMoveTabToPane(payload.tabId, targetPaneId);
  }
  context.onReorderTabsInPane(targetPaneId, nextTargetTabIds);
}

export function applyWorkspaceSplitPaneDrop(
  context: WorkspaceTabDragScopeInput,
  payload: WorkspaceTabPayload,
  targetPaneId: string,
  position: SplitDropZonePosition,
): void {
  if (!canAcceptWorkspaceTabDrop(context, payload, targetPaneId, "split-pane")) {
    return;
  }
  if (position === "center") {
    if (payload.paneId !== targetPaneId) {
      context.onMoveTabToPane(payload.tabId, targetPaneId);
    }
    return;
  }
  context.onSplitPane({
    tabId: payload.tabId,
    targetPaneId,
    position,
  });
}

export function WorkspaceTabDragScope({ children, ...input }: WorkspaceTabDragScopeProps) {
  const readInput = useStableEvent(() => input);
  const { session } = useDragRuntime();
  const { workspace } = input;
  const { t } = useTranslation();
  const toast = useToast();
  const agentTabDropTracking = useAgentTabDropTracking();

  /** Drops onto a sidebar workspace row, which lives outside the tab strip. */
  const applySidebarWorkspaceDrop = useCallback(
    async (drop: {
      agentId: string;
      tabId: string;
      targetWorkspaceId: string;
      targetServerId?: string;
    }) => {
      const sourceSession = useSessionStore.getState().sessions[workspace.serverId];
      const result = await moveAgentTabToExistingWorkspace({
        session: sessionFromStore(sourceSession),
        layout: useWorkspaceLayoutStore.getState(),
        navigation: { navigateToWorkspace },
        messages: buildMoveAgentTabMessages(t),
        serverId: workspace.serverId,
        sourceWorkspaceId: workspace.workspaceId,
        targetWorkspaceId: drop.targetWorkspaceId,
        targetServerId: drop.targetServerId,
        agentId: drop.agentId,
        tabId: drop.tabId,
      });
      const targetSession = drop.targetServerId
        ? useSessionStore.getState().sessions[drop.targetServerId]
        : sourceSession;
      const targetWorkspaceName = targetSession?.workspaces.get(drop.targetWorkspaceId)?.name ?? "";
      const described = describeMoveAgentTabResult(result, {
        existing: t("workspace.tabs.toasts.movedToWorkspace", {
          workspaceName: targetWorkspaceName,
        }),
        created: t("workspace.tabs.toasts.movedToNewWorkspace"),
      });
      if (described.kind === "error") {
        toast.error(described.message);
        return;
      }
      toast.show(described.message, { variant: "success" });
    },
    [workspace, t, toast],
  );

  const moveOutside = useStableEvent(applySidebarWorkspaceDrop);
  useEffect(() => {
    if (!isWeb) return;
    let cancel: (() => void) | undefined;
    const unsubscribe = session.observeDrag((payload) => {
      if (payload.kind !== "workspace-tab" || payload.workspaceKey !== workspace.key) return;
      const target = readInput().uiTabs.find((tab) => tab.tabId === payload.tabId)?.target;
      if (target?.kind !== "agent") return;
      agentTabDropTracking.begin({serverId:workspace.serverId, sourceWorkspaceId:workspace.workspaceId, agentId:target.agentId, tabId:payload.tabId});
      cancel = agentTabDropTracking.end;
      return (released) => {
        if (!cancel) return;
        cancel = undefined;
        const drop = agentTabDropTracking.end();
        if (released && drop) void moveOutside({ agentId: drop.drag.agentId, tabId: payload.tabId, targetServerId: drop.target.serverId, targetWorkspaceId: drop.target.workspaceId });
      };
    });
    return () => { unsubscribe(); cancel?.(); cancel = undefined; };
  }, [session, workspace, agentTabDropTracking, moveOutside, readInput]);

  const canDropTabInPane = useCallback(
    (payload: WorkspaceTabPayload, targetPaneId: string, kind: WorkspaceTabDropKind) =>
      canAcceptWorkspaceTabDrop(readInput(), payload, targetPaneId, kind),
    [readInput],
  );

  const reorderTabsInPane = useCallback(
    (paneId: string, tabIds: string[]) => {
      readInput().onReorderTabsInPane(paneId, tabIds);
    },
    [readInput],
  );

  const dropTabInPaneStrip = useCallback(
    (payload: WorkspaceTabPayload, targetPaneId: string, insertionIndex: number) => {
      applyWorkspaceTabStripDrop(readInput(), payload, targetPaneId, insertionIndex);
    },
    [readInput],
  );

  const dropTabOnSplitPane = useCallback(
    (payload: WorkspaceTabPayload, targetPaneId: string, position: SplitDropZonePosition) => {
      applyWorkspaceSplitPaneDrop(readInput(), payload, targetPaneId, position);
    },
    [readInput],
  );

  const renderTabPreview = useCallback(
    (tabId: string) => {
      const current = readInput();
      return (
        <View style={styles.ghostOffset}>
          <WorkspaceTabDragGhost
            tabId={tabId}
            uiTabs={current.uiTabs}
            workspace={current.workspace}
          />
        </View>
      );
    },
    [readInput],
  );

  const capabilities = useMemo<WorkspaceTabDragCapabilities>(
    () => ({
      workspaceKey: workspace.key,
      allowCrossPane: input.allowCrossPane,
      canDropTabInPane,
      reorderTabsInPane,
      dropTabInPaneStrip,
      dropTabOnSplitPane,
      renderTabPreview,
    }),
    [
      canDropTabInPane,
      dropTabInPaneStrip,
      dropTabOnSplitPane,
      workspace.key, input.allowCrossPane,
      renderTabPreview,
      reorderTabsInPane,
    ],
  );

  return <WorkspaceTabDragContext value={capabilities}>{children}</WorkspaceTabDragContext>;
}

const styles = StyleSheet.create(() => ({
  ghostOffset: {
    marginLeft: 8,
    marginTop: 8,
    pointerEvents: "none",
  },
}));
