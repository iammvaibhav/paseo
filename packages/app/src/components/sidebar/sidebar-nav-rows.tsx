import { router, usePathname } from "expo-router";
import MessageSquareText from "lucide-react-native/icons/message-square-text";
import AlarmClock from "lucide-react-native/icons/alarm-clock";
import { useTopics } from "@/topics/use-topics";
import { openTopicList } from "@/topics/navigation";
import { StyleSheet } from "react-native-unistyles";
import History from "lucide-react-native/icons/rotate-ccw-clock";
import SquareKanban from "lucide-react-native/icons/square-kanban";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { selectHostFeature } from "@/runtime/host-features";
import { shownSidebarItems, useSidebarArrangement } from "@/sidebar-nav";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  buildItsaplanRoute,
  buildNewWorkspaceRoute,
  buildSessionsRoute,
} from "@/utils/host-routes";

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
}

/** The top-level plugin items the user keeps visible, in display order. */
export function useVisibleSidebarNavItems() {
  const { arrangement } = useSidebarArrangement("wide");
  return useMemo(() => shownSidebarItems(arrangement.header), [arrangement]);
}

/**
 * Top-level sidebar plugin navigation, ordered and filtered by the user's
 * `sidebarNavItems` preference. Renders nothing — not even the group wrapper —
 * when no plugin items are visible.
 */
export function SidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const visibleItems = useVisibleSidebarNavItems();
  const groupRef = useRef<View | null>(null);

  if (visibleItems.length === 0) return null;

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {visibleItems.map((item) => (
        <PluginSidebarItem
          key={item.key}
          group={item.group}
          section="header"
          fallbackAnchorRef={groupRef}
          onBeforeNavigate={onBeforeNavigate}
        />
      ))}
    </View>
  );
}

/** The fork's fixed destinations are not arrangeable plugin items. */
export function SidebarPlacesRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const available = useTopics((s) => s.available);
  const needsYou = useTopics((s) =>
    s.error
      ? null
      : s.topics.reduce((count, topic) => count + Number(topic.state === "needs_you"), 0),
  );
  const badge = useMemo(
    () =>
      needsYou ? (
        <Text testID="topics-count" style={styles.count}>
          {needsYou}
        </Text>
      ) : null,
    [needsYou],
  );
  const openTopics = useCallback(() => {
    onBeforeNavigate?.();
    openTopicList();
  }, [onBeforeNavigate]);
  const openWatches = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/watches");
  }, [onBeforeNavigate]);
  const openHistory = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSessionsRoute());
  }, [onBeforeNavigate]);
  const openItsaplan = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildItsaplanRoute());
  }, [onBeforeNavigate]);

  return (
    <View style={style}>
      {available ? (
        <SidebarHeaderRow
          icon={MessageSquareText}
          label="Topics"
          onPress={openTopics}
          isActive={pathname === "/topics"}
          testID="sidebar-topics"
          variant="compact"
          trailing={badge}
        />
      ) : null}
      <SidebarHeaderRow
        icon={AlarmClock}
        label={t("watches.title")}
        onPress={openWatches}
        isActive={pathname === "/watches"}
        testID="sidebar-watches"
        variant="compact"
      />
      <SidebarHeaderRow
        icon={History}
        label={t("sidebar.sections.sessions")}
        onPress={openHistory}
        isActive={pathname.includes("/sessions")}
        testID="sidebar-sessions"
        variant="compact"
      />
      <SidebarHeaderRow
        icon={SquareKanban}
        label={t("sidebar.sections.itsaplan")}
        onPress={openItsaplan}
        isActive={pathname.includes("/itsaplan")}
        testID="sidebar-itsaplan"
        variant="compact"
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  count: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
}));

export function resolveOpenNewWorkspaceRoute(
  sessionState: ReturnType<typeof useSessionStore.getState>,
  serverId: string | null,
  workspaceId: string | null,
) {
  if (!serverId) {
    return buildNewWorkspaceRoute();
  }

  const activeWorkspace = selectWorkspace(sessionState, serverId, workspaceId);
  // The next workspace starts where the active one is: with no project when it has none.
  if (activeWorkspace?.projectId === null) {
    const noProject = selectHostFeature(sessionState, serverId, "projectlessWorkspaces");
    return buildNewWorkspaceRoute({ serverId, noProject });
  }
  if (!activeWorkspace?.projectId || !activeWorkspace.projectRootPath) {
    return buildNewWorkspaceRoute({ serverId });
  }
  const supportsWorkspaceMultiplicity = selectHostFeature(
    sessionState,
    serverId,
    "workspaceMultiplicity",
  );
  if (
    !supportsWorkspaceMultiplicity &&
    !canCreateWorktreeForProjectKind(activeWorkspace.projectKind)
  ) {
    return buildNewWorkspaceRoute({ serverId });
  }
  return buildNewWorkspaceRoute({
    serverId,
    sourceDirectory: activeWorkspace.projectRootPath,
    projectId: activeWorkspace.projectId,
  });
}

/**
 * Opens New workspace in the active workspace's project when its host can make another one, or
 * with no project when the active workspace has none.
 */
export function useOpenNewWorkspace(onBeforeNavigate?: () => void): () => void {
  const getRouteLocation = useGetCurrentRouteLocation();

  return useCallback(() => {
    onBeforeNavigate?.();
    const activeWorkspaceSelection = getRouteLocation().activeWorkspace;
    router.navigate(
      resolveOpenNewWorkspaceRoute(
        useSessionStore.getState(),
        activeWorkspaceSelection?.serverId ?? null,
        activeWorkspaceSelection?.workspaceId ?? null,
      ),
    );
  }, [getRouteLocation, onBeforeNavigate]);
}
