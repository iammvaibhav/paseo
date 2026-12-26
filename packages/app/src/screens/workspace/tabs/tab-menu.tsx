import React, { Fragment, useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArrowLeftToLine from "lucide-react-native/icons/arrow-left-to-line";
import ArrowRightToLine from "lucide-react-native/icons/arrow-right-to-line";
import CircleCheck from "lucide-react-native/icons/circle-check";
import Copy from "lucide-react-native/icons/copy";
import CopyX from "lucide-react-native/icons/copy-x";
import ExternalLink from "lucide-react-native/icons/external-link";
import FolderInput from "lucide-react-native/icons/folder-input";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import Pencil from "lucide-react-native/icons/pencil";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import X from "lucide-react-native/icons/x";
import { useAgentReminderMenu, type AgentReminderMenu } from "@/agent-reminders/reminder-menu";
import { MoveAgentModal } from "@/components/move-agent-modal";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import { getIsElectron, isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { getDesktopHost } from "@/desktop/host";
import { useFilePanelOpenWithMenu } from "@/file-panels";
import type { TabMenuContext } from "@/screens/workspace/tabs/tab-strip";
import { FileTabMenu } from "@/screens/workspace/use-file-tab-menu";
import {
  buildWorkspaceDesktopTabActions,
  type WorkspaceTabMenuEntry,
  type WorkspaceTabMenuLabels,
} from "@/screens/workspace/workspace-tab-menu";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { Theme } from "@/styles/theme";
import { resolveSessionAgent } from "@/utils/agent-snapshots";
import { buildHostWorkspaceTabRoute } from "@/utils/host-routes";
import { deriveSidebarLifecycleBucket } from "@/utils/sidebar-agent-state";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  buildMoveAgentTabMessages,
  describeMoveAgentTabResult,
  moveAgentTabToNewWorkspace,
  sessionFromStore,
} from "@/workspace-tabs/move-agent-tab";

const DROPDOWN_WIDTH = 220;

const ThemedX = withUnistyles(X);
const ThemedCopy = withUnistyles(Copy);
const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedArrowLeftToLine = withUnistyles(ArrowLeftToLine);
const ThemedArrowRightToLine = withUnistyles(ArrowRightToLine);
const ThemedCopyX = withUnistyles(CopyX);
const ThemedPencil = withUnistyles(Pencil);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedFolderInput = withUnistyles(FolderInput);
const ThemedExternalLink = withUnistyles(ExternalLink);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface TabMenuProps extends TabMenuContext {
  tab: WorkspaceTabDescriptor;
  /** Scopes "close to the left / right / others". Without it, the tab's own pane. */
  paneId: string | undefined;
  onReloadAgent: (agentId: string) => Promise<void>;
}

/** The context menu of one workspace tab. */
export function TabMenu({
  tab,
  paneId,
  index,
  tabCount,
  dismissHover,
  onReloadAgent,
}: TabMenuProps) {
  const { t } = useTranslation();
  const workspace = useWorkspaceRef();
  const { commands, dialogs } = useWorkspaceScreenModel();
  const labels = useMemo<WorkspaceTabMenuLabels>(
    () => ({
      markDone: t("workspace.tabs.menu.markDone"),
      copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
      copyAgentId: t("workspace.tabs.menu.copyAgentId"),
      copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
      moveToNewWorkspace: t("workspace.tabs.menu.moveToNewWorkspace"),
      openInNewWindow: t("workspace.tabs.menu.openInNewWindow"),
      rename: t("workspace.tabs.menu.rename"),
      closeAbove: t("workspace.tabs.menu.closeAbove"),
      closeBelow: t("workspace.tabs.menu.closeBelow"),
      closeLeft: t("workspace.tabs.menu.closeLeft"),
      closeRight: t("workspace.tabs.menu.closeRight"),
      closeOthers: t("workspace.tabs.menu.closeOthers"),
      reloadAgent: t("workspace.tabs.menu.reloadAgent"),
      reloadAgentTooltip: t("workspace.tabs.menu.reloadAgentTooltip"),
      close: t("workspace.tabs.menu.close"),
    }),
    [t],
  );
  const handleRename = useCallback(
    (renamed: WorkspaceTabDescriptor) => {
      dismissHover();
      dialogs.openRenameTab(renamed);
    },
    [dialogs, dismissHover],
  );
  const agentActions = useAgentTabMenuActions(workspace, tab, dismissHover);
  const { contextMenuTestId, menuEntries } = useMemo(
    () =>
      buildWorkspaceDesktopTabActions({
        tab,
        index,
        tabCount,
        serverId: workspace.serverId,
        showMarkDone: agentActions.showMarkDone,
        onMarkDone: agentActions.markDone,
        onCopyResumeCommand: commands.copy.resumeCommand,
        onCopyAgentId: commands.copy.agentId,
        onCopyTerminalId: commands.copy.terminalId,
        onMoveToNewWorkspace: agentActions.moveToNewWorkspace,
        onMoveAgent: tab.target.kind === "agent" ? agentActions.openMoveModal : undefined,
        onOpenInNewWindow: agentActions.openInNewWindow,
        onReloadAgent,
        onRenameTab: handleRename,
        onCloseTab: commands.tabs.close,
        onCloseTabsToLeft: (tabId) => commands.tabs.closeToLeft(tabId, paneId),
        onCloseTabsToRight: (tabId) => commands.tabs.closeToRight(tabId, paneId),
        onCloseOtherTabs: (tabId) => commands.tabs.closeOthers(tabId, paneId),
        labels,
      }),
    [
      agentActions.markDone,
      agentActions.moveToNewWorkspace,
      agentActions.openInNewWindow,
      agentActions.openMoveModal,
      agentActions.showMarkDone,
      commands,
      handleRename,
      index,
      labels,
      onReloadAgent,
      paneId,
      tab,
      tabCount,
      workspace.serverId,
    ],
  );
  const reminderMenu = useTabReminderMenu(menuEntries, contextMenuTestId);
  const content = {
    workspace,
    tab,
    testId: contextMenuTestId,
    entries: menuEntries,
    reminderMenu,
  };

  return (
    <>
      {menuEntries.some((entry) => entry.kind === "file-panel-open-with") ? (
        <FileTabMenuContent {...content} />
      ) : (
        renderTabMenuContent(content)
      )}
      {agentActions.moveModal}
    </>
  );
}

/** The tab's "Remind me" submenu; inert for tabs without an agent. */
function useTabReminderMenu(
  entries: readonly WorkspaceTabMenuEntry[],
  fallbackTestID: string,
): AgentReminderMenu {
  const entry = entries.find((candidate) => candidate.kind === "remind-me");
  return useAgentReminderMenu({
    serverId: entry?.serverId ?? "",
    agentId: entry?.agentId ?? "",
    testIDBase: entry?.testIDBase ?? fallbackTestID,
  });
}

/** Mark done, move and open-in-new-window for one tab, and the move dialog they open. */
function useAgentTabMenuActions(
  workspace: WorkspaceRef,
  tab: WorkspaceTabDescriptor,
  dismissHover: () => void,
) {
  const { t } = useTranslation();
  const toast = useToast();
  const { serverId, workspaceId } = workspace;
  const agentId = tab.target.kind === "agent" ? tab.target.agentId : null;
  const tabAgent = useSessionStore((state) =>
    agentId ? resolveSessionAgent(state.sessions[serverId], agentId) : null,
  );
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const showMarkDone =
    tabAgent !== null &&
    deriveSidebarLifecycleBucket({
      bucket: tabAgent.bucket,
      status: tabAgent.status,
      pendingPermissionCount: tabAgent.pendingPermissions.length,
      attentionReason: tabAgent.attentionReason,
      stoppedBy: tabAgent.stoppedBy,
    }) === "ready";
  const markDone = useCallback(() => {
    if (!agentId || !client) {
      return;
    }
    void client.missionControlLifecycleSet({ serverId, agentId, action: "done" }).catch(() => {
      // Best-effort bookkeeping; a failed set leaves the agent Ready.
    });
  }, [agentId, client, serverId]);
  const moveToNewWorkspace = useCallback(
    async (movedAgentId: string) => {
      const result = await moveAgentTabToNewWorkspace({
        session: sessionFromStore(useSessionStore.getState().sessions[serverId]),
        layout: useWorkspaceLayoutStore.getState(),
        navigation: { navigateToWorkspace },
        messages: buildMoveAgentTabMessages(t),
        serverId,
        sourceWorkspaceId: workspaceId,
        agentId: movedAgentId,
        tabId: tab.tabId,
      });
      const described = describeMoveAgentTabResult(result, {
        existing: t("workspace.tabs.toasts.movedToWorkspace", { workspaceName: "" }),
        created: t("workspace.tabs.toasts.movedToNewWorkspace"),
      });
      if (described.kind === "error") {
        toast.error(described.message);
        return;
      }
      toast.show(described.message, { variant: "success" });
    },
    [serverId, t, tab.tabId, toast, workspaceId],
  );
  const openInNewWindow = useCallback(
    (openedTab: WorkspaceTabDescriptor) => {
      const route = buildHostWorkspaceTabRoute(serverId, workspaceId, openedTab.target);
      if (getIsElectron()) {
        void getDesktopHost()
          ?.window?.openNew?.({ initialRoute: route })
          ?.catch((error) => {
            console.warn("[workspace-tabs] openNew failed", error);
            toast.error(t("workspace.tabs.menu.openInNewWindowFailed"));
          });
        return;
      }
      if (isWeb && typeof window !== "undefined") {
        try {
          window.open(route, "_blank");
        } catch (error) {
          console.warn("[workspace-tabs] window.open failed", error);
          toast.error(t("workspace.tabs.menu.openInNewWindowFailed"));
        }
      }
    },
    [serverId, t, toast, workspaceId],
  );
  const [isMoveModalOpen, setIsMoveModalOpen] = useState(false);
  // The dialog covers the chip and closes without a pointer-leave.
  const openMoveModal = useCallback(() => {
    dismissHover();
    setIsMoveModalOpen(true);
  }, [dismissHover]);
  const closeMoveModal = useCallback(() => {
    setIsMoveModalOpen(false);
  }, []);
  const moveModal =
    agentId && isMoveModalOpen ? (
      <MoveAgentModal
        visible
        onClose={closeMoveModal}
        agentId={agentId}
        tabId={tab.tabId}
        sourceServerId={serverId}
        sourceWorkspaceId={workspaceId}
      />
    ) : null;
  return { showMarkDone, markDone, moveToNewWorkspace, openInNewWindow, openMoveModal, moveModal };
}

interface TabMenuContentProps {
  workspace: WorkspaceRef;
  tab: WorkspaceTabDescriptor;
  testId: string;
  entries: readonly WorkspaceTabMenuEntry[];
  reminderMenu: AgentReminderMenu;
}

function FileTabMenuContent(props: TabMenuContentProps) {
  const { workspace, tab, testId } = props;
  const openWith = useFilePanelOpenWithMenu({ workspace, tabId: tab.tabId }, testId);
  return renderTabMenuContent({ ...props, openWith });
}

function renderTabMenuContent({
  workspace,
  tab,
  testId,
  entries,
  reminderMenu,
  openWith,
}: TabMenuContentProps & { openWith?: ReturnType<typeof useFilePanelOpenWithMenu> }) {
  const pages = openWith ? [...reminderMenu.pages, ...openWith.pages] : reminderMenu.pages;
  return (
    <ContextMenuContent align="start" minWidth={DROPDOWN_WIDTH} pages={pages} testID={testId}>
      {entries.map((entry) => {
        switch (entry.kind) {
          case "separator":
            return <ContextMenuSeparator key={entry.key} />;
          case "remind-me":
            return <Fragment key={entry.key}>{reminderMenu.trigger}</Fragment>;
          case "file-actions":
            return (
              <FileTabMenu key={entry.key} workspace={workspace} tab={tab} testIDBase={testId} />
            );
          case "file-panel-open-with":
            return <Fragment key={entry.key}>{openWith?.trigger}</Fragment>;
          case "item":
            return <TabContextMenuItem key={entry.key} entry={entry} />;
        }
      })}
    </ContextMenuContent>
  );
}

function TabContextMenuItem({
  entry,
}: {
  entry: Extract<WorkspaceTabMenuEntry, { kind: "item" }>;
}) {
  const leading = useMemo(() => {
    switch (entry.icon) {
      case "copy":
        return <ThemedCopy size={16} uniProps={mutedColorMapping} />;
      case "rotate-cw":
        return <ThemedRotateCw size={16} uniProps={mutedColorMapping} />;
      case "arrow-left-to-line":
        return <ThemedArrowLeftToLine size={16} uniProps={mutedColorMapping} />;
      case "arrow-right-to-line":
        return <ThemedArrowRightToLine size={16} uniProps={mutedColorMapping} />;
      case "copy-x":
        return <ThemedCopyX size={16} uniProps={mutedColorMapping} />;
      case "pencil":
        return <ThemedPencil size={16} uniProps={mutedColorMapping} />;
      case "circle-check":
        return <ThemedCircleCheck size={16} uniProps={mutedColorMapping} />;
      case "folder-plus":
        return <ThemedFolderPlus size={16} uniProps={mutedColorMapping} />;
      case "folder-input":
        return <ThemedFolderInput size={16} uniProps={mutedColorMapping} />;
      case "external-link":
        return <ThemedExternalLink size={16} uniProps={mutedColorMapping} />;
      case "x":
        return <ThemedX size={16} uniProps={mutedColorMapping} />;
      default:
        return undefined;
    }
  }, [entry.icon]);
  const trailing = useMemo(
    () => (entry.hint ? <Text style={styles.menuItemHint}>{entry.hint}</Text> : undefined),
    [entry.hint],
  );
  return (
    <ContextMenuItem
      testID={entry.testID}
      disabled={entry.disabled}
      destructive={entry.destructive}
      onSelect={entry.onSelect}
      tooltip={entry.tooltip}
      leading={leading}
      trailing={trailing}
    >
      {entry.label}
    </ContextMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  menuItemHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
