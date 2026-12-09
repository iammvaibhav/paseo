import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SidebarAgentViewPreferencesMenu } from "@/components/sidebar/agent-view/menu";
import {
  SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
  SidebarDisplayPreferencesMenu,
} from "@/components/sidebar/display-preferences/menu";
import { trailingRailMargin } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { SidebarViewToggle } from "@/components/sidebar/sidebar-view-toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";

/**
 * The Workspaces section header, which the agent view shares as its Agents header. It carries the
 * view toggle and the current view's display menu, which is the way back out of a filter, so a
 * list that a filter emptied still shows it. `ruled` is false when nothing sits above it in the
 * list and the nav separator already draws the line.
 */
export function WorkspacesSectionHeader({ ruled }: { ruled: boolean }) {
  const { t } = useTranslation();
  const isAgentView = useSidebarViewStore((state) => state.viewMode === "agents");
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedWorkspaces);
  const toggle = useSidebarCollapsedSectionsStore((state) => state.toggleWorkspacesCollapsed);
  return (
    <SidebarSectionHeader
      title={isAgentView ? t("sidebar.agentView.title") : "Workspaces"}
      collapsed={collapsed}
      onToggle={toggle}
      ruled={ruled}
      testID="sidebar-workspaces-section-header"
      actions={isAgentView ? agentViewActions : workspacesViewActions}
    />
  );
}

function HeaderActions({ isAgentView }: { isAgentView: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <SidebarViewToggle />
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <View style={styles.railSlot}>
            {isAgentView ? <SidebarAgentViewPreferencesMenu /> : <SidebarDisplayPreferencesMenu />}
          </View>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>
            {isAgentView ? t("sidebar.agentView.display.trigger") : "Display preferences"}
          </Text>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

// One element per view for every render, so the header's `actions` prop keeps its identity.
const workspacesViewActions = <HeaderActions isAgentView={false} />;
const agentViewActions = <HeaderActions isAgentView />;

const styles = StyleSheet.create((theme) => ({
  // The menu's icon sits on the trailing glyph rail with the group chevrons and row kebabs.
  railSlot: {
    marginRight: trailingRailMargin({
      touch: SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
      pointer: SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
    }),
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
