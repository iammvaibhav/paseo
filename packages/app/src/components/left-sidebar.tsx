import { CompactSidebarTopChrome } from "./desktop/compact-sidebar-top-chrome";
import { router } from "expo-router";
import { SidebarViewSlot, useIsDefaultSidebarViewShown } from "@/plugins/sidebar-view";
import { useAddHost } from "@/hosts/add-host";
import type { LucideIcon } from "lucide-react-native";
import Archive from "lucide-react-native/icons/archive";
import Blocks from "lucide-react-native/icons/blocks";
import ChartColumn from "lucide-react-native/icons/chart-column";
import CircleGauge from "lucide-react-native/icons/circle-gauge";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import GitBranch from "lucide-react-native/icons/git-branch";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import { useTranslation } from "react-i18next";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { ScrollView as GHScrollView } from "react-native-gesture-handler";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { WINDOW_NO_DRAG_DATASET } from "@/components/desktop/titlebar-drag-region";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { WindowSidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { resolveDesktopSidebarWidth } from "@/components/desktop-sidebar-layout";
import { useLeadingRegionLayout, useSetLeadingResizeActive } from "@/shell-layout/provider";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import {
  SIDEBAR_CONTENT_END_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import { SidebarAgentViewList } from "@/components/sidebar/agent-view/list";
import { SidebarSearchBar } from "@/components/sidebar/sidebar-search-bar";
import { WorkspacesSectionHeader } from "@/components/sidebar/workspaces-section-header";
import { SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { SidebarListTopScrimProvider } from "@/components/sidebar/sidebar-list-scroll";
import { SidebarToastRegion, SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { SidebarSelectionHost, useIsSidebarSelectionMode } from "@/sidebar-selection";
import {
  SidebarNavRows,
  SidebarPlacesRows,
  useOpenNewWorkspace,
  useVisibleSidebarNavItems,
} from "@/components/sidebar/sidebar-nav-rows";
import {
  FooterIconButton,
  IconTooltipContent,
} from "@/components/sidebar/sidebar-footer-icon-button";
import { SidebarHelpMenu } from "@/components/sidebar/sidebar-help-menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import {
  SidebarFooterOverflowMenu,
  type SidebarFooterOverflowEntry,
} from "@/components/sidebar/sidebar-footer-overflow-menu";
import {
  isSidebarFooterAction,
  resolveSidebarFooterLayout,
  SIDEBAR_FOOTER_ACTIONS,
  sidebarFooterReservedSlots,
  type SidebarFooterAction,
} from "@/components/sidebar-footer-layout";
import { ICON_BUTTON_SIZES, mapLayout } from "@/components/ui/control-geometry";
import { iconButtonChromeHang, useIconButtonChromeStyle } from "@/components/ui/icon-button-chrome";
import { useEdgeResize } from "@/components/resize-handle";
import { SidebarProviderUsageMenu } from "@/provider-usage/sidebar-menu";
import { DensityIcon } from "@/components/ui/density-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isNative as platformIsNative } from "@/constants/platform";
import { useOpenFleetStats } from "@/desktop/fleet-stats";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useImportSession } from "@/hooks/use-import-session";
import { useShortcutKeys } from "@/keyboard";
import { density } from "@/styles/density";
import { SPACING, type Theme } from "@/styles/theme";
import {
  SidebarWorkspaceList,
  useSidebarEntriesMap,
  useSidebarListMeta,
  type SidebarEntriesStore,
} from "@/components/sidebar/workspaces";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { isPluginSidebarFooterIcon } from "@/plugins/sidebar-groups";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  shownSidebarItems,
  useSidebarArrangement,
  type SidebarNavItem,
  type PluginSidebarNavItem,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import { useHasWindowChromeObstruction } from "@/utils/desktop-window";
import { systemBackPress, type BackPressSource } from "@/components/ui/isolated-bottom-sheet-modal";
import { useCloseAgentListGesture } from "@/mobile-panels/gestures";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import {
  buildPluginsRoute,
  buildSettingsHostSectionRoute,
  buildSettingsSectionRoute,
} from "@/utils/host-routes";
import { useGetCurrentRouteLocation, useIsPluginsRoute } from "@/navigation/route-location";
import { getSettingsSidebarWorkspace } from "@/navigation/settings-presentation";
import { openSettingsFromSidebar } from "@/navigation/settings-navigation";
import { SHOWS_UPSTREAM_USAGE, UsageSidebarRoot, useOpenSidebarUsage } from "@/usage-ui";
import { SidebarAgentListSkeleton } from "./sidebar-agent-list-skeleton";
import { SidebarCalloutSlot } from "./sidebar-callout-slot";
import { PhoneSidebarChrome, type PhoneMoreActions } from "./sidebar/phone";

/** The footer icon line's inset; the overflow layout counts it as space the buttons can't use. */
const FOOTER_ROW_PADDING = SPACING[2];
/** Upstream's Usage icon comes with its usage views; the fork's Plan usage has its own slot. */
const SHOWN_FOOTER_ACTIONS = SHOWS_UPSTREAM_USAGE
  ? SIDEBAR_FOOTER_ACTIONS
  : SIDEBAR_FOOTER_ACTIONS.filter((action) => action !== "usage");
/** The workspace list pads its rows by this much; the top bar shares its trailing rail. */
const LIST_INSET = SPACING[2];

const DEV_BUILD_LABEL = process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;

const ThemedGitBranch = withUnistyles(GitBranch);
const accentForegroundColorMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
});

function DevBuildBadge({ label }: { label: string }) {
  return (
    <View
      pointerEvents="none"
      style={styles.devBuildBadge}
      testID="dev-build-label"
      accessibilityLabel={`Development build: ${label}`}
    >
      <ThemedGitBranch size={12} uniProps={accentForegroundColorMapping} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.devBuildBadgeText}>
        {label}
      </Text>
    </View>
  );
}

interface SidebarLabels {
  addProject: string;
  archived: string;
  hosts: string;
  newWorkspace: string;
  plugins: string;
  search: string;
  settings: string;
  searchHosts: string;
  usage: string;
  closeSidebar: string;
}

export function useCompactSidebarBackHandler(input: {
  enabled: boolean;
  closeSidebar: () => void;
  backPressSource?: BackPressSource;
}): void {
  const { enabled, closeSidebar, backPressSource = systemBackPress } = input;
  const isCompactSidebarOpen = usePanelStore(
    (state) => enabled && selectPresentedMobilePanel(state) === "agent-list",
  );
  useEffect(() => {
    if (!isCompactSidebarOpen) {
      return;
    }
    return backPressSource.subscribe(() => {
      if (usePanelStore.getState().mobilePanel.closingWorkspaceSidebar) {
        // Consume Back throughout the entire close slide (before and after laidOut()) so it
        // neither strips the switch cover off already-navigated destination UI nor pops the stack.
        return true;
      }
      closeSidebar();
      return true;
    });
  }, [backPressSource, closeSidebar, isCompactSidebarOpen]);
}

export const LeftSidebar = memo(function LeftSidebar({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const isCompactLayout = useIsCompactFormFactor();
  const leading = useLeadingRegionLayout();
  const viewport = useViewportSnapshot();
  const getRouteLocation = useGetCurrentRouteLocation();
  const closeSidebar = usePanelStore((state) => state.showMobileAgent);
  const setSidebarWidth = usePanelStore((state) => state.setSidebarWidth);

  const openProjectPicker = useOpenAddProject();
  const { open: openImportSession, sheet: importSessionSheet } = useImportSession();

  const readSidebarSettingsOrigin = useCallback(() => {
    const location = getRouteLocation();
    const settingsSidebarWorkspace = getSettingsSidebarWorkspace({
      isSettingsRoute: location.isSettingsRoute,
      isCompact: isCompactLayout,
    });
    return {
      pathname: location.pathname,
      workspace: location.activeWorkspace ?? settingsSidebarWorkspace,
    };
  }, [getRouteLocation, isCompactLayout]);

  // Workspace destinations close the overlay; Settings retains it for the return journey.
  const handleOpenProject = useCallback(() => {
    void openProjectPicker();
  }, [openProjectPicker]);

  const handleSettings = useCallback(() => {
    const { pathname, workspace } = readSidebarSettingsOrigin();
    openSettingsFromSidebar({
      workspace,
      isCompact: isCompactLayout,
      currentPathname: pathname,
    });
  }, [isCompactLayout, readSidebarSettingsOrigin]);

  const handleAddHost = useAddHost();

  const handleManageHosts = useCallback(() => {
    const { pathname, workspace } = readSidebarSettingsOrigin();
    openSettingsFromSidebar({
      workspace,
      isCompact: isCompactLayout,
      currentPathname: pathname,
      route: buildSettingsSectionRoute("hosts"),
    });
  }, [isCompactLayout, readSidebarSettingsOrigin]);

  const handleOpenHostSettings = useCallback(
    (serverId: string) => {
      const { pathname, workspace } = readSidebarSettingsOrigin();
      openSettingsFromSidebar({
        workspace,
        isCompact: isCompactLayout,
        currentPathname: pathname,
        route: buildSettingsHostSectionRoute(serverId, "daemon"),
      });
    },
    [isCompactLayout, readSidebarSettingsOrigin],
  );

  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);

  const handleArchived = useCallback(() => {
    setCommandCenterOpen(true, { tab: "archived" });
  }, [setCommandCenterOpen]);

  const handlePlugins = useCallback(() => {
    closeSidebar();
    router.push(buildPluginsRoute());
  }, [closeSidebar]);

  const labels = useMemo(
    (): SidebarLabels => ({
      addProject: t("sidebar.actions.addProject"),
      archived: t("sidebar.archived.title"),
      hosts: t("sidebar.actions.hosts"),
      newWorkspace: t(builtinSidebarNavLabelKey("new-workspace")),
      plugins: t("sidebar.plugins.title"),
      search: t(builtinSidebarNavLabelKey("search")),
      settings: t("sidebar.actions.settings"),
      searchHosts: t("sidebar.host.searchPlaceholder"),
      usage: t("sidebar.footer.usage"),
      closeSidebar: t("sidebar.actions.closeSidebar"),
    }),
    [t],
  );

  const isDocked = leading.placement === "dock";
  const isOverlay = leading.placement === "overlay";
  useCompactSidebarBackHandler({
    enabled: isCompactLayout && isOverlay,
    closeSidebar,
  });
  const hasDivision = isDocked && !leading.resizable;
  // The built-in list draws no scrollbar. A plugin's view may, along the edge the handle sits on.
  const showsDefaultView = useIsDefaultSidebarViewShown();
  const viewportWidth = Math.max(
    0,
    viewport.width - viewport.safeArea.left - viewport.safeArea.right,
  );

  const { gesture: closeGesture, gestureRef: closeGestureRef } = useCloseAgentListGesture(
    leading.placement === "overlay",
  );

  const clampSidebarWidth = useCallback(
    (requestedWidth: number) => {
      "worklet";
      return resolveDesktopSidebarWidth({ requestedWidth, viewportWidth });
    },
    [viewportWidth],
  );
  const resize = useEdgeResize({
    edge: "right",
    width: leading.width,
    enabled: leading.resizable,
    clampWidth: clampSidebarWidth,
    onResize: setSidebarWidth,
  });
  const isDragging = resize.dragging;

  const setLeadingResizeActive = useSetLeadingResizeActive();
  useEffect(() => {
    setLeadingResizeActive({ active: isDragging });
    return () => {
      if (isDragging) setLeadingResizeActive({ active: false });
    };
  }, [isDragging, setLeadingResizeActive]);

  const { finePointer } = usePointerCapabilities();

  // In compact mode, the list runs to the screen's bottom edge under the system navigation area;
  // PhoneSidebarChrome's floating controls and top capsule clear the bottom and right insets.
  const sidebarSurfaceStyle = useMemo(
    () => [
      styles.sidebarSurface,
      {
        paddingTop: leading.insets.top,
        paddingBottom: isCompactLayout ? 0 : leading.insets.bottom,
        paddingLeft: isCompactLayout ? 0 : leading.insets.left,
        paddingRight: isCompactLayout ? 0 : leading.insets.right,
      },
    ],
    [
      isCompactLayout,
      leading.insets.bottom,
      leading.insets.left,
      leading.insets.right,
      leading.insets.top,
    ],
  );

  const phoneMoreActions = useMemo<PhoneMoreActions>(
    () => ({
      closeSidebar,
      onAddProject: handleOpenProject,
      onSettings: handleSettings,
      onAddHost: handleAddHost,
      onManageHosts: handleManageHosts,
      onOpenHostSettings: handleOpenHostSettings,
    }),
    [
      closeSidebar,
      handleOpenProject,
      handleSettings,
      handleAddHost,
      handleManageHosts,
      handleOpenHostSettings,
    ],
  );

  // The desktop nav block always holds the fork's History and itsaplan rows.
  const desktopTopScrimHeight = isCompactLayout ? 0 : SPACING[2];

  const renderSidebarContent = useCallback(
    (phoneListTop: ReactNode) => {
      const listLeading = isCompactLayout ? phoneListTop : undefined;
      return (
        <>
          {!isCompactLayout ? <DesktopSidebarNavRows onBeforeNavigate={closeSidebar} /> : null}

          <SidebarListTopScrimProvider height={desktopTopScrimHeight}>
            <SidebarWorkspaceBody
              active={active}
              closeSidebar={closeSidebar}
              leading={listLeading}
              onAddProject={handleOpenProject}
              onImportSession={openImportSession}
              parentGestureRef={closeGestureRef}
            />
          </SidebarListTopScrimProvider>

          {!isCompactLayout ? <SidebarCalloutSlot /> : null}

          {!isCompactLayout ? (
            <SidebarFooter
              handleOpenProject={handleOpenProject}
              handleArchived={handleArchived}
              handlePlugins={handlePlugins}
              handleSettings={handleSettings}
              labels={labels}
              handleAddHost={handleAddHost}
              handleManageHosts={handleManageHosts}
              handleOpenHostSettings={handleOpenHostSettings}
              onBeforeNavigate={closeSidebar}
            />
          ) : null}
        </>
      );
    },
    [
      active,
      closeGestureRef,
      closeSidebar,
      desktopTopScrimHeight,
      handleAddHost,
      handleArchived,
      handleManageHosts,
      handleOpenHostSettings,
      handleOpenProject,
      handlePlugins,
      handleSettings,
      isCompactLayout,
      labels,
      openImportSession,
    ],
  );

  return (
    <>
      <RetainedPanelActivity active={active}>
        <MobilePanelOverlay
          panel="agent-list"
          presentation={isOverlay ? "overlay" : "dock"}
          dockVisible={isDocked && leading.visible}
          closeGesture={closeGesture}
        >
          <ResizableDockFrame
            docked={isDocked}
            resize={resize}
            resizeHandleTestID="left-sidebar-resize-handle"
            divider={!isCompactLayout && !hasDivision}
            scrollbarOnEdge={!showsDefaultView}
          >
            <View style={sidebarSurfaceStyle}>
              <SidebarTopChrome
                isCompact={isCompactLayout}
                isDocked={isDocked}
                active={active}
                closeSidebar={closeSidebar}
                searchLabel={labels.search}
                newWorkspaceLabel={labels.newWorkspace}
              />

              <PhoneSidebarChrome
                enabled={isCompactLayout}
                showCloseButton={finePointer}
                actions={phoneMoreActions}
              >
                {renderSidebarContent}
              </PhoneSidebarChrome>
            </View>
          </ResizableDockFrame>
        </MobilePanelOverlay>
      </RetainedPanelActivity>
      {importSessionSheet}
    </>
  );
});

type SidebarWorkspaceListProps = React.ComponentProps<typeof SidebarWorkspaceList>;

function DesktopSidebarNavRows({ onBeforeNavigate }: { onBeforeNavigate: () => void }) {
  const hasNavRows = useVisibleSidebarNavItems().length > 0;
  return (
    <SidebarNavScroll>
      {hasNavRows ? (
        <>
          <SidebarNavRows style={styles.sidebarHeaderGroup} onBeforeNavigate={onBeforeNavigate} />
          <SidebarSeparator />
        </>
      ) : null}
      <SidebarPlacesRows style={styles.sidebarHeaderGroup} onBeforeNavigate={onBeforeNavigate} />
    </SidebarNavScroll>
  );
}

function SidebarSelectionHostConnector({
  active,
  entriesStore,
}: {
  active: boolean;
  entriesStore: SidebarEntriesStore;
}) {
  const selectionMode = useIsSidebarSelectionMode();
  const workspaceEntriesByKey = useSidebarEntriesMap(entriesStore, selectionMode && active);
  return <SidebarSelectionHost active={active} workspaceEntriesByKey={workspaceEntriesByKey} />;
}

function SidebarWorkspaceBody({
  active,
  closeSidebar,
  leading,
  onAddProject,
  onImportSession,
  parentGestureRef,
}: Pick<SidebarWorkspaceListProps, "onAddProject" | "onImportSession" | "parentGestureRef"> & {
  active: boolean;
  closeSidebar: () => void;
  leading: ReactNode;
}) {
  const isCompact = useIsCompactFormFactor();
  const hasActiveHostFilter = useSidebarViewStore((state) => state.hostFilters.length > 0);
  const viewMode = useSidebarViewStore((state) => state.viewMode);
  const { entriesStore, isInitialLoad } = useSidebarListMeta();

  const showSkeleton = isInitialLoad && !hasActiveHostFilter;
  // The desktop search bar stays put above the list; on a phone it scrolls with the list's top.
  const listLeading = useMemo(
    () =>
      isCompact ? (
        <>
          {leading}
          <SidebarSearchBar />
        </>
      ) : (
        leading
      ),
    [isCompact, leading],
  );

  let list: ReactNode;
  if (viewMode === "agents") {
    list = (
      <>
        {listLeading}
        <SidebarAgentViewList
          active={active}
          onAgentPress={closeSidebar}
          parentGestureRef={parentGestureRef}
        />
      </>
    );
  } else if (showSkeleton) {
    list = (
      <>
        {listLeading}
        <SidebarWorkspaceSkeleton />
      </>
    );
  } else {
    list = (
      <SidebarWorkspaceList
        leading={listLeading}
        onAddProject={onAddProject}
        onImportSession={onImportSession}
        parentGestureRef={parentGestureRef}
        onBeforeCreateNavigate={closeSidebar}
        onAgentPress={closeSidebar}
      />
    );
  }

  return (
    <SidebarViewSlot dismiss={closeSidebar} aboveReplacement={leading}>
      <SidebarToastRegion active={active}>
        {isCompact ? null : <SidebarSearchBar />}
        {list}
        <SidebarSelectionHostConnector active={active} entriesStore={entriesStore} />
      </SidebarToastRegion>
    </SidebarViewSlot>
  );
}

/** The Workspaces header stays reachable above the loading rows, so the view toggle is too. */
function SidebarWorkspaceSkeleton() {
  return (
    <SidebarToastStage>
      <View style={styles.workspaceSkeleton}>
        <ScrollView
          style={styles.workspaceSkeleton}
          contentContainerStyle={styles.workspaceSkeletonContent}
          showsVerticalScrollIndicator={false}
        >
          <WorkspacesSectionHeader ruled={false} />
          <SidebarAgentListSkeleton />
        </ScrollView>
      </View>
    </SidebarToastStage>
  );
}

const SidebarTopChrome = memo(function SidebarTopChrome({
  isCompact,
  isDocked,
  active,
  closeSidebar,
  searchLabel,
  newWorkspaceLabel,
}: {
  isCompact: boolean;
  isDocked: boolean;
  active: boolean;
  closeSidebar: () => void;
  searchLabel: string;
  newWorkspaceLabel: string;
}) {
  if (isCompact) {
    return <CompactSidebarTopChrome />;
  }
  return (
    <DesktopSidebarTopChrome
      isDocked={isDocked}
      active={active}
      closeSidebar={closeSidebar}
      searchLabel={searchLabel}
      newWorkspaceLabel={newWorkspaceLabel}
    />
  );
});

function DesktopSidebarTopChrome({
  isDocked,
  active,
  closeSidebar,
  searchLabel,
  newWorkspaceLabel,
}: {
  isDocked: boolean;
  active: boolean;
  closeSidebar: () => void;
  searchLabel: string;
  newWorkspaceLabel: string;
}) {
  const hasTopLeftWindowControls = useHasWindowChromeObstruction("top-left");
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const searchKeys = useShortcutKeys(builtinSidebarNavShortcutAction("search"));
  const newWorkspaceKeys = useShortcutKeys(builtinSidebarNavShortcutAction("new-workspace"));
  const handleSearch = useCallback(() => {
    setCommandCenterOpen(true);
  }, [setCommandCenterOpen]);
  const handleNewWorkspace = useOpenNewWorkspace(closeSidebar);
  const showSidebarToggle = !hasTopLeftWindowControls && (isDocked || active);

  return (
    <View style={styles.sidebarDragArea}>
      <TitlebarDragSurface style={styles.desktopChromeRow}>
        {showSidebarToggle ? (
          <WindowSidebarMenuToggle style={styles.topBarLeadingToggle} tooltipSide="bottom" />
        ) : null}
        <View style={styles.chromeSpacer} />
        {DEV_BUILD_LABEL ? <DevBuildBadge label={DEV_BUILD_LABEL} /> : null}
        <View style={styles.topBarActions}>
          <TopBarIconButton
            onPress={handleSearch}
            testID="sidebar-search"
            label={searchLabel}
            icon={builtinSidebarNavIcon("search")}
            shortcutKeys={searchKeys}
          />
          <TopBarIconButton
            onPress={handleNewWorkspace}
            testID="sidebar-global-new-workspace"
            label={newWorkspaceLabel}
            icon={builtinSidebarNavIcon("new-workspace")}
            shortcutKeys={newWorkspaceKeys}
          />
        </View>
      </TitlebarDragSurface>
    </View>
  );
}

function TopBarIconButton({
  onPress,
  testID,
  label,
  icon,
  shortcutKeys,
}: {
  onPress: () => void;
  testID: string;
  label: string;
  icon: LucideIcon;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
}) {
  const buttonStyle = useIconButtonChromeStyle({ size: "large" });
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        style={buttonStyle}
        testID={testID}
        nativeID={testID}
        collapsable={false}
        accessible
        accessibilityLabel={label}
        accessibilityRole="button"
        dataSet={WINDOW_NO_DRAG_DATASET}
        onPress={onPress}
      >
        {({ hovered }) => (
          <DensityIcon icon={icon} size="md" color={hovered ? "foreground" : "foregroundMuted"} />
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8} testID={`${testID}-tooltip`}>
        <IconTooltipContent label={label} shortcutKeys={shortcutKeys} />
      </TooltipContent>
    </Tooltip>
  );
}
function SidebarFooterHostPicker({
  label,
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: {
  label: string;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}) {
  const triggerRef = useRef<View | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const handleOpen = useCallback(() => setIsOpen(true), []);

  return (
    <SidebarHostPicker
      label={label}
      open={isOpen}
      onOpenChange={setIsOpen}
      anchorRef={triggerRef}
      onAddHost={onAddHost}
      onManageHosts={onManageHosts}
      onOpenHostSettings={onOpenHostSettings}
    >
      <FooterIconButton
        buttonRef={triggerRef}
        onPress={handleOpen}
        testID="sidebar-hosts-trigger"
        label={label}
        icon={Server}
        // Server's two boxes fill more of the square than the other glyphs.
        iconSizeAdjustment={-1}
      />
    </SidebarHostPicker>
  );
}

/**
 * Fork-only, Electron-only: collects omp stats across every host and shows the
 * merged dashboard in its own desktop window (docs/omp-fleet-stats.md).
 */
function SidebarFleetStatsButton() {
  const { t } = useTranslation();
  const { open, isOpening } = useOpenFleetStats();

  if (!getIsElectron()) {
    return null;
  }
  return (
    <FooterIconButton
      onPress={open}
      testID="sidebar-fleet-stats"
      label={isOpening ? t("sidebar.fleetStats.collecting") : t("sidebar.fleetStats.label")}
      icon={ChartColumn}
      isBusy={isOpening}
    />
  );
}

export function SidebarFooter({
  handleOpenProject,
  handleArchived,
  handlePlugins,
  handleSettings,
  labels,
  handleAddHost,
  handleManageHosts,
  handleOpenHostSettings,
  onBeforeNavigate,
}: {
  handleOpenProject: () => void;
  handleArchived: () => void;
  handlePlugins: () => void;
  handleSettings: () => void;
  labels: {
    addProject: string;
    archived: string;
    hosts: string;
    plugins: string;
    settings: string;
    searchHosts: string;
    usage: string;
  };
  handleAddHost: () => void;
  handleManageHosts: () => void;
  handleOpenHostSettings: (serverId: string) => void;
  onBeforeNavigate?: () => void;
}) {
  const newAgentKeys = useShortcutKeys("paseo/project.open");
  const settingsKeys = useShortcutKeys("paseo/settings.toggle");
  const geometry = useLeadingRegionLayout();
  const { arrangement } = useSidebarArrangement("wide");
  const footerItems = shownSidebarItems(arrangement.footer);
  const iconItems = footerItems.filter(
    (item): item is PluginSidebarNavItem<"footer"> =>
      item.kind === "plugin" && isPluginSidebarFooterIcon(item.group),
  );
  const iconKeys = iconItems.map((item) => item.key);
  // The fork's fleet stats and provider usage buttons keep their slots; the shared actions split
  // the width left after them.
  const layout = resolveSidebarFooterLayout({
    rowWidth: Math.max(
      0,
      geometry.footerRowWidth - sidebarFooterReservedSlots() * geometry.footerControlSize,
    ),
    controlSize: geometry.footerControlSize,
    rowPadding: FOOTER_ROW_PADDING,
    actions: SHOWN_FOOTER_ACTIONS,
    pluginActions: iconKeys,
  });
  const { inline, overflow }: { inline: readonly string[]; overflow: readonly string[] } = layout;
  const iconItemsByKey = new Map(iconItems.map((item) => [item.key, item] as const));
  const overflowEntries: SidebarFooterOverflowEntry[] = [];
  for (const key of overflow) {
    const pluginItem = iconItemsByKey.get(key);
    if (pluginItem) {
      overflowEntries.push({ kind: "plugin", item: pluginItem });
    } else if (isSidebarFooterAction(key)) {
      overflowEntries.push({ kind: "action", action: key });
    }
  }
  const pluginsOpen = useIsPluginsRoute();
  // Archived is a Command Center tab, not a route.
  const archivedOpen = useKeyboardShortcutsStore(
    (state) => state.commandCenterOpen && state.commandCenterTab === "archived",
  );
  const iconLineRef = useRef<View | null>(null);
  const isInline = (action: SidebarFooterAction) => inline.includes(action);

  // One line of icons: Add project, Hosts, Archived, Plugins, plugin icons, the fork's fleet stats
  // and Plan usage, then Help and Settings at the end. Shared actions that don't fit move behind a
  // caret before Settings; the fork's buttons keep their slots. The one whose screen is open is
  // highlighted.
  return (
    <UsageSidebarRoot>
      <View style={styles.footerContainer} testID="sidebar-footer">
        <SidebarFooterRows
          visibleItems={footerItems.filter((item) => !iconKeys.includes(item.key))}
          onBeforeNavigate={onBeforeNavigate}
        />
        <View
          ref={iconLineRef}
          collapsable={false}
          style={styles.sidebarFooter}
          testID="sidebar-footer-bottom-line"
        >
          {isInline("add-project") ? (
            <FooterIconButton
              onPress={handleOpenProject}
              testID="sidebar-add-project"
              label={labels.addProject}
              icon={FolderPlus}
              shortcutKeys={newAgentKeys}
            />
          ) : null}
          {isInline("usage") ? <SidebarUsageIcon label={labels.usage} /> : null}
          {isInline("hosts") ? (
            <SidebarFooterHostPicker
              label={labels.hosts}
              onAddHost={handleAddHost}
              onManageHosts={handleManageHosts}
              onOpenHostSettings={handleOpenHostSettings}
            />
          ) : null}
          {isInline("archived") ? (
            <FooterIconButton
              onPress={handleArchived}
              testID="sidebar-archived"
              label={labels.archived}
              icon={Archive}
              active={archivedOpen}
            />
          ) : null}
          {isInline("plugins") ? (
            <FooterIconButton
              onPress={handlePlugins}
              testID="sidebar-plugins"
              label={labels.plugins}
              icon={Blocks}
              active={pluginsOpen}
            />
          ) : null}
          {iconItems.map((item) =>
            inline.includes(item.key) ? (
              <PluginSidebarItem
                key={item.key}
                group={item.group}
                section="footer"
                presentation="icon"
                fallbackAnchorRef={iconLineRef}
                onBeforeNavigate={onBeforeNavigate}
              />
            ) : null,
          )}
          <SidebarFleetStatsButton />
          <SidebarProviderUsageMenu />
          <View style={styles.footerSpacer} />
          {isInline("help") ? <SidebarHelpMenu /> : null}
          {overflowEntries.length > 0 ? (
            <SidebarFooterOverflowMenu
              entries={overflowEntries}
              onBeforePluginNavigate={onBeforeNavigate}
              labels={labels}
              onAddProject={handleOpenProject}
              onArchived={handleArchived}
              onPlugins={handlePlugins}
              onSettings={handleSettings}
              onAddHost={handleAddHost}
              onManageHosts={handleManageHosts}
              onOpenHostSettings={handleOpenHostSettings}
            />
          ) : null}
          {isInline("settings") ? (
            <FooterIconButton
              onPress={handleSettings}
              testID="sidebar-settings"
              label={labels.settings}
              icon={Settings}
              shortcutKeys={settingsKeys}
            />
          ) : null}
        </View>
      </View>
    </UsageSidebarRoot>
  );
}

function SidebarUsageIcon({ label }: { label: string }) {
  const openUsage = useOpenSidebarUsage();
  return (
    <FooterIconButton
      onPress={openUsage}
      testID="sidebar-usage-icon"
      label={label}
      icon={CircleGauge}
    />
  );
}

/**
 * The plugin footer rows in the user's `sidebarFooterItems` order. Each row the user keeps on is
 * there from the first frame, whatever its data.
 */
function SidebarFooterRows({
  visibleItems,
  onBeforeNavigate,
}: {
  visibleItems: readonly SidebarNavItem<"footer">[];
  onBeforeNavigate?: () => void;
}) {
  const rowsRef = useRef<View | null>(null);
  if (visibleItems.length === 0) return null;
  return (
    <>
      <View ref={rowsRef} collapsable={false} style={styles.footerRows}>
        {visibleItems.map((item) =>
          item.kind === "plugin" ? (
            <PluginSidebarItem
              key={item.key}
              group={item.group}
              section="footer"
              fallbackAnchorRef={rowsRef}
              onBeforeNavigate={onBeforeNavigate}
            />
          ) : null,
        )}
      </View>
      <View style={styles.footerRowsSpacer} />
    </>
  );
}

// The capped, scrolling nav block above the wide list, with the divider below it. The divider is
// a sibling because Unistyles does not patch the gesture-handler ScrollView.
function SidebarNavScroll({ children }: { children: ReactNode }) {
  return (
    <>
      {platformIsNative ? (
        <GHScrollView
          // Keep vertical scroll and the sidebar close pan mutually exclusive: whichever activates
          // first cancels the other so slow vertical drift during a close drag never scrolls nav rows.
          style={styles.navScroll}
          showsVerticalScrollIndicator={false}
          alwaysBounceVertical={false}
          testID="sidebar-nav-scroll"
        >
          {children}
        </GHScrollView>
      ) : (
        <ScrollView
          style={styles.navScroll}
          showsVerticalScrollIndicator={false}
          alwaysBounceVertical={false}
          testID="sidebar-nav-scroll"
        >
          {children}
        </ScrollView>
      )}
      <SidebarSeparator testID="sidebar-nav-separator" />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The rows start flush: the chrome row or top band above them gives the inset.
  sidebarHeaderGroup: {
    gap: 2,
    paddingBottom: theme.spacing[1.5],
  },
  // The nav block caps at half the sidebar; a long item list scrolls inside the
  // cap instead of crowding the workspace list off a short screen.
  navScroll: {
    flexGrow: 0,
    flexShrink: 1,
    maxHeight: "50%",
  },
  sidebarSurface: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surfaceSidebar,
  },
  sidebarDragArea: {
    position: "relative",
  },
  workspaceSkeleton: {
    flex: 1,
    minHeight: 0,
  },
  workspaceSkeletonContent: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: 2,
    paddingBottom: theme.spacing[4],
  },
  desktopChromeRow: {
    position: "relative",
    height: HEADER_INNER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: theme.spacing[4],
    paddingRight: LIST_INSET + SIDEBAR_CONTENT_END_INSET,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: "transparent",
  },
  topBarLeadingToggle: {
    marginLeft: iconButtonChromeHang("large"),
  },
  chromeSpacer: {
    flex: 1,
  },
  topBarActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    marginRight: trailingRailMargin(ICON_BUTTON_SIZES.large),
  },
  devBuildBadge: {
    maxWidth: "45%",
    marginRight: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  devBuildBadgeText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.accentForeground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  footerContainer: {
    borderTopWidth: 1,
    borderTopColor: "transparent",
  },
  // Buttons sit edge to edge; their own inset spaces the glyphs.
  // As tall as its buttons from the first frame, which places none until the row has measured.
  sidebarFooter: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: mapLayout(density.iconButton, (height) => height + theme.spacing[1.5] * 2),
    paddingHorizontal: FOOTER_ROW_PADDING,
    paddingVertical: theme.spacing[1.5],
  },
  // Pushes Help and Settings to the end of the icon line.
  footerSpacer: {
    flex: 1,
  },
  // Usage and plugin rows sit above the footer's icon line, spaced like the header nav rows.
  footerRows: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
    gap: 2,
  },
  footerRowsSpacer: {
    height: theme.borderWidth[1],
  },
}));
