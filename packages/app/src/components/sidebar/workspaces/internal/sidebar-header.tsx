import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { router, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { Text, View, type GestureResponderEvent, type PointerEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import CircleCheck from "lucide-react-native/icons/circle-check";
import CircleX from "lucide-react-native/icons/circle-x";
import ExternalLink from "lucide-react-native/icons/external-link";
import MessageCircleQuestion from "lucide-react-native/icons/message-circle-question-mark";
import Settings from "lucide-react-native/icons/settings";
import SquareKanban from "lucide-react-native/icons/square-kanban";
import Trash2 from "lucide-react-native/icons/trash";
import { NoProjectFolderIcon } from "@/components/icons/no-project-folder-icon";
import { PieCircleIcon } from "@/components/icons/pie-circle-icon";
import {
  SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
  SidebarDisplayPreferencesMenu,
} from "@/components/sidebar/display-preferences/menu";
import { ProjectLeadingVisual } from "@/components/sidebar/project-leading-visual";
import {
  SidebarGroupChevron,
  SidebarGroupNewWorkspaceButton,
  SidebarInlineChevron,
  sidebarGroupStyles,
} from "@/components/sidebar/sidebar-group-header";
import { sectionActionSlot } from "@/components/sidebar/sidebar-metrics";
import {
  getSidebarBackdropStyle,
  useSidebarSurface,
  useSidebarSurfaceStyles,
} from "@/components/sidebar-surface";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { SidebarViewToggle } from "@/components/sidebar/sidebar-view-toggle";
import { SidebarWorkspaceAgentDropIndicator } from "@/components/sidebar/sidebar-workspace-drop-indicator";
import { WaitingRingIcon } from "@/components/status-ring/waiting";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { controlSizingForLayout } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { isHoverPointer } from "@/components/ui/menu/menu-pointer";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isWeb as platformIsWeb } from "@/constants/platform";
import { useViewportWindowHold } from "@/components/viewport-window";
import { useToast } from "@/contexts/toast-context";
import { DragHandle } from "@/dnd";
import { getDesktopHost } from "@/desktop/host";
import { resolveProjectScope, useHistoryAskStore } from "@/history-ask";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import type { StatusBucket } from "@/hooks/sidebar-status-view-model";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { resolveProjectItsaplanKey } from "@/itsaplan/itsaplan-project-key";
import { setItsaplanSelectedProject } from "@/itsaplan/itsaplan-selected-project";
import { navigateItsaplanEmbedProject, prefetchItsaplanProject } from "@/itsaplan/itsaplan-webview";
import { useMountedOnceNeeded } from "@/hooks/use-mounted-once-needed";
import { useRemoveProject } from "@/projects/use-remove-project";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useProjectHostPreferenceStore } from "@/stores/project-host-preference-store";
import { useSidebarRevealStore } from "@/stores/sidebar-reveal-store";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import { densityIconBox, densityIconProps } from "@/styles/density";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import {
  buildItsaplanRoute,
  buildNewWorkspaceRoute,
  buildProjectSettingsRoute,
  buildSessionsRoute,
} from "@/utils/host-routes";
import {
  resolveProjectCreateHost,
  resolveSidebarProjectBaseWorkspaceTarget,
  type SidebarProjectBaseWorkspaceTarget,
} from "@/utils/sidebar-project-row-model";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import { useAgentTabDropRow } from "@/workspace-tabs/use-agent-tab-drop";
import { useSidebarModelStores } from "./model-provider";
import { resolveNoProjectCreateServerId } from "./projection";
import { useSidebarDragPressGuard } from "./sidebar-drag-sequence";
import type { CreateTarget, Fold, Header, Mark, ProjectHeaderMenu } from "./types";

const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedTrash2 = withUnistyles(Trash2);
const ThemedSettings = withUnistyles(Settings);
const ThemedSquareKanban = withUnistyles(SquareKanban);
const ThemedMessageCircleQuestion = withUnistyles(MessageCircleQuestion);
const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedWaitingRingIcon = withUnistyles(WaitingRingIcon);
const ThemedHalfCircle = withUnistyles(function HalfCircle(props: { size: number; color: string }) {
  return <PieCircleIcon {...props} fraction={0.5} />;
});
const ThemedCircleX = withUnistyles(CircleX);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const mutedGroupIconProps = densityIconProps("sm", (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const needsInputGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
}));
const failedGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined,
}));
const attentionGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
}));
const runningGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "running" }) ?? undefined,
}));
const waitingGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "waiting" }) ?? undefined,
}));

const trash2LeadingIcon = <ThemedTrash2 size={14} uniProps={foregroundMutedColorMapping} />;
const settingsLeadingIcon = <ThemedSettings size={14} uniProps={foregroundMutedColorMapping} />;
const openInNewWindowLeadingIcon = (
  <ThemedExternalLink size={14} uniProps={foregroundMutedColorMapping} />
);
const askHistoryLeadingIcon = (
  <ThemedMessageCircleQuestion size={14} uniProps={foregroundMutedColorMapping} />
);

function DisplayMenuAction() {
  const { t } = useTranslation();
  return (
    <>
      <SidebarViewToggle />
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <View style={styles.displayMenuRailSlot}>
            <SidebarDisplayPreferencesMenu />
          </View>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{t("sidebar.display.trigger")}</Text>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

// One element for every render, so SidebarSectionHeader's `actions` prop keeps its identity.
const displayMenuAction = <DisplayMenuAction />;
// A phone keeps the display menu in the top capsule; the header keeps the fork's view toggle.
const compactDisplayMenuAction = <SidebarViewToggle />;

function navigateToCreateTarget(
  target: CreateTarget,
  activeServerId: string | null,
  onBeforeCreateNavigate?: () => void,
): void {
  onBeforeCreateNavigate?.();
  if (target.kind === "inProject") {
    const host = resolveProjectCreateHost(target, activeServerId);
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: host.serverId,
        sourceDirectory: host.iconWorkingDir,
        displayName: target.displayName,
        projectId: host.projectId,
      }) as Href,
    );
    return;
  }
  const serverId = resolveNoProjectCreateServerId(target, activeServerId);
  router.navigate(buildNewWorkspaceRoute({ serverId, noProject: true }) as Href);
}

export interface SidebarHeaderProps {
  header: Header;
  peek?: boolean;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  draggable?: boolean;
  isDragging?: boolean;
}

/**
 * Generic header renderer for both section-level and group-level sidebar headers.
 * Switches solely on `header.level`, `header.mark`, `header.chevron`, `header.create`,
 * `header.displayMenu`, and `header.menu`.
 */
export const SidebarHeader = memo(function SidebarHeader({
  header,
  peek = false,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  draggable = false,
  isDragging = false,
}: SidebarHeaderProps) {
  if (header.level === "section") {
    return <SectionLevelHeader header={header} peek={peek} onToggleFold={onToggleFold} />;
  }
  return (
    <GroupLevelHeader
      header={header}
      onToggleFold={onToggleFold}
      onExpand={onExpand}
      onBeforeCreateNavigate={onBeforeCreateNavigate}
      draggable={draggable}
      isDragging={isDragging}
    />
  );
});

function SectionLevelHeader({
  header,
  peek,
  onToggleFold,
}: {
  header: Header;
  peek: boolean;
  onToggleFold: (fold: Fold) => void;
}) {
  const isCompact = useIsCompactFormFactor();
  const handleToggle = useCallback(() => {
    onToggleFold(header.fold);
  }, [header.fold, onToggleFold]);
  const displayAction = isCompact ? compactDisplayMenuAction : displayMenuAction;

  return (
    <SidebarSectionHeader
      title={header.title}
      collapsed={header.collapsed}
      onToggle={handleToggle}
      ruled={header.ruled ?? true}
      showRule={header.showRule ?? true}
      peek={peek}
      chevron={header.chevron === "trailing" ? "trailing" : "afterTitle"}
      actions={header.displayMenu ? displayAction : undefined}
      testID={header.testID}
    />
  );
}

function GroupLevelHeader({
  header,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  draggable,
  isDragging,
}: {
  header: Header;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  draggable: boolean;
  isDragging: boolean;
}) {
  if (header.menu) {
    return (
      <GroupHeaderWithMenu
        header={header}
        menu={header.menu}
        onToggleFold={onToggleFold}
        onExpand={onExpand}
        onBeforeCreateNavigate={onBeforeCreateNavigate}
        draggable={draggable}
        isDragging={isDragging}
      />
    );
  }
  return (
    <PlainGroupHeader
      header={header}
      onToggleFold={onToggleFold}
      onExpand={onExpand}
      onBeforeCreateNavigate={onBeforeCreateNavigate}
      draggable={draggable}
      isDragging={isDragging}
    />
  );
}

function resolveProjectLocalPath(menu: ProjectHeaderMenu, localServerId: string | null): string {
  if (!localServerId) return "";
  return menu.hosts.find((host) => host.serverId === localServerId)?.iconWorkingDir.trim() ?? "";
}

/**
 * The project's root checkout an agent tab dropped on the project row moves into (ADR 0001): on
 * the host last used for the project when it still has one, else the first host that does.
 */
function useProjectBaseWorkspaceTarget(
  menu: ProjectHeaderMenu,
): SidebarProjectBaseWorkspaceTarget | null {
  const serverIds = useMemo(() => menu.hosts.map((host) => host.serverId), [menu.hosts]);
  const baseWorkspaceByServerId = useHostFeatureMap(serverIds, "baseWorkspace");
  const preferredHostServerId = useProjectHostPreferenceStore(
    (state) => state.lastUsedHostByProject[menu.viewKey] ?? null,
  );
  return useMemo(
    () =>
      resolveSidebarProjectBaseWorkspaceTarget(
        menu,
        baseWorkspaceByServerId,
        preferredHostServerId,
      ),
    [baseWorkspaceByServerId, menu, preferredHostServerId],
  );
}

/** How long a project revealed from the command center or agent view stays highlighted. */
const PROJECT_REVEAL_HIGHLIGHT_MS = 1600;

/**
 * Consume a sidebar reveal request for this project: scroll the row into view (web) and
 * highlight it briefly. True while the highlight shows.
 */
function useProjectRevealHighlight(
  projectViewKey: string,
  rowNodeRef: { current: View | null },
): boolean {
  const revealNonce = useSidebarRevealStore((state) =>
    state.projectViewKey === projectViewKey ? state.nonce : null,
  );
  const clearReveal = useSidebarRevealStore((state) => state.clear);
  useEffect(() => {
    if (revealNonce === null) return;
    // Let the expanded workspaces lay out first so the scroll lands on the final position.
    const frame = requestAnimationFrame(() => {
      const node = rowNodeRef.current as unknown;
      if (platformIsWeb && node instanceof HTMLElement) {
        node.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
    const timer = setTimeout(() => clearReveal(revealNonce), PROJECT_REVEAL_HIGHLIGHT_MS);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [clearReveal, revealNonce, rowNodeRef]);
  return revealNonce !== null;
}

function GroupHeaderWithMenu({
  header,
  menu,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  draggable,
  isDragging,
}: {
  header: Header;
  menu: ProjectHeaderMenu;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  draggable: boolean;
  isDragging: boolean;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const sidebarSurface = useSidebarSurface();
  const surfaceStyles = useSidebarSurfaceStyles();
  const menuMounted = useMountedOnceNeeded(contextMenuOpen);
  const { isRemoving, isRemovalInProgress, removeProject } = useRemoveProject({
    displayName: menu.projectName,
    hosts: menu.hosts,
  });
  // The menu belongs to this header, and leaving mid-removal would cancel the removal.
  useViewportWindowHold(contextMenuOpen || isRemovalInProgress);

  const { onPressIn: handlePressIn, consumeDidDrag } = useSidebarDragPressGuard(isDragging);

  const localDaemonServerId = useLocalDaemonServerId();
  const projectPath = resolveProjectLocalPath(menu, localDaemonServerId);
  const settingsTarget = menu.hosts[0] ?? null;
  const baseWorkspaceTarget = useProjectBaseWorkspaceTarget(menu);
  const baseWorkspaceKey = baseWorkspaceTarget
    ? `${baseWorkspaceTarget.serverId}:${baseWorkspaceTarget.workspaceId}`
    : "";
  const { dropRowRef, isDropTarget: isAgentTabDropTarget } = useAgentTabDropRow({
    serverId: baseWorkspaceTarget?.serverId ?? "",
    workspaceId: baseWorkspaceTarget?.workspaceId ?? "",
    workspaceKey: baseWorkspaceKey,
    disabled: !baseWorkspaceTarget,
  });
  const rowNodeRef = useRef<View | null>(null);
  const setRowRef = useCallback(
    (node: View | null) => {
      rowNodeRef.current = node;
      dropRowRef(node);
    },
    [dropRowRef],
  );
  const isRevealed = useProjectRevealHighlight(menu.viewKey, rowNodeRef);
  const itsaplanKey = useMemo(() => resolveProjectItsaplanKey(menu, menu.projectName), [menu]);
  useEffect(() => {
    if (isHovered && itsaplanKey) prefetchItsaplanProject(itsaplanKey);
  }, [isHovered, itsaplanKey]);
  const revealsWithoutHover = useRevealsWithoutHover();
  const itsaplanVisible = isHovered || revealsWithoutHover;
  const itsaplanButton = useMemo(
    () => (
      <ProjectItsaplanButton
        projectKey={itsaplanKey}
        displayName={menu.projectName}
        visible={itsaplanVisible}
        testID={`sidebar-project-itsaplan-${menu.viewKey}`}
      />
    ),
    [itsaplanKey, itsaplanVisible, menu.projectName, menu.viewKey],
  );

  const handlePress = useCallback(() => {
    if (consumeDidDrag()) return;
    if (header.collapsed) onExpand?.();
    onToggleFold(header.fold);
  }, [consumeDidDrag, header.collapsed, header.fold, onExpand, onToggleFold]);

  const handlePointerEnter = useCallback(
    (event: PointerEvent) => {
      if (!isHoverPointer(event)) return;
      if (!contextMenuOpen) setIsHovered(true);
    },
    [contextMenuOpen],
  );
  const handlePointerLeave = useCallback((event: PointerEvent) => {
    if (!isHoverPointer(event)) return;
    setIsHovered(false);
  }, []);
  const handleContextMenuOpenChange = useCallback((open: boolean) => {
    setContextMenuOpen(open);
    if (open) setIsHovered(false);
  }, []);

  const restingBackdrop = getSidebarRowBackdrop({
    surface: sidebarSurface,
    isDragging,
    selected: false,
    isHovered,
  });
  const backdrop = getSidebarRowBackdrop({
    surface: sidebarSurface,
    isDragging,
    isHighlighted,
    selected: false,
    isHovered,
  });
  const fillStyle =
    restingBackdrop === sidebarSurface ? undefined : getSidebarBackdropStyle(restingBackdrop);
  const rowStyle = useMemo(
    () => [
      sidebarGroupStyles.header,
      styles.groupHeaderWithMenu,
      isDragging && styles.groupHeaderDragging,
      fillStyle,
      isRevealed && styles.groupHeaderRevealed,
    ],
    [fillStyle, isDragging, isRevealed],
  );

  const headerTrigger = (
    <View ref={setRowRef} onPointerEnter={handlePointerEnter} onPointerLeave={handlePointerLeave}>
      <ContextMenuTrigger
        enabledOnMobile={false}
        accessibilityRole="button"
        aria-expanded={!header.collapsed}
        style={rowStyle}
        highlightStyle={surfaceStyles.selected}
        onHighlightChange={setIsHighlighted}
        onPressIn={handlePressIn}
        onPress={handlePress}
        testID={header.testID}
      >
        <GroupHeaderBody
          header={header}
          isHovered={isHovered}
          backdrop={backdrop}
          isArchiving={isRemoving}
          onBeforeCreateNavigate={onBeforeCreateNavigate}
          trailingAction={itsaplanButton}
        />
      </ContextMenuTrigger>
      {isAgentTabDropTarget && baseWorkspaceTarget ? (
        <SidebarWorkspaceAgentDropIndicator workspaceKey={baseWorkspaceKey} />
      ) : null}
    </View>
  );

  return (
    <ContextMenu
      enabledOnMobile={false}
      open={contextMenuOpen}
      onOpenChange={handleContextMenuOpenChange}
    >
      {draggable ? <DragHandle variant="container">{headerTrigger}</DragHandle> : headerTrigger}
      {menuMounted ? (
        <ContextMenuContent
          align="start"
          width={220}
          testID={`sidebar-project-context-menu-${menu.viewKey}`}
        >
          <ProjectMenuItems
            menu={menu}
            projectViewKey={menu.viewKey}
            settingsTarget={settingsTarget}
            projectPath={projectPath}
            onRemoveProject={removeProject}
            removeProjectStatus={isRemoving ? "pending" : "idle"}
          />
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}

function PlainGroupHeader({
  header,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  draggable,
  isDragging,
}: {
  header: Header;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  draggable: boolean;
  isDragging: boolean;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);
  const sidebarSurface = useSidebarSurface();
  const surfaceStyles = useSidebarSurfaceStyles();

  const { onPressIn: handlePressIn, consumeDidDrag } = useSidebarDragPressGuard(isDragging);

  const handlePress = useCallback(() => {
    if (consumeDidDrag()) return;
    if (header.collapsed) onExpand?.();
    onToggleFold(header.fold);
  }, [consumeDidDrag, header.collapsed, header.fold, onExpand, onToggleFold]);

  const handlePointerEnter = useCallback((event: PointerEvent) => {
    if (isHoverPointer(event)) setIsHovered(true);
  }, []);
  const handlePointerLeave = useCallback((event: PointerEvent) => {
    if (isHoverPointer(event)) setIsHovered(false);
  }, []);

  const restingBackdrop = getSidebarRowBackdrop({
    surface: sidebarSurface,
    isDragging,
    selected: false,
    isHovered,
  });
  const backdrop = getSidebarRowBackdrop({
    surface: sidebarSurface,
    isDragging,
    isHighlighted,
    selected: false,
    isHovered,
  });
  const fillStyle =
    restingBackdrop === sidebarSurface ? undefined : getSidebarBackdropStyle(restingBackdrop);
  const rowStyle = useMemo(
    () => [sidebarGroupStyles.header, isDragging && styles.groupHeaderDragging, fillStyle],
    [fillStyle, isDragging],
  );
  const hasExplicitLabel = header.label !== header.title;
  const accessibilityState = useMemo(
    () => (hasExplicitLabel ? { expanded: !header.collapsed } : undefined),
    [hasExplicitLabel, header.collapsed],
  );

  const headerButton = (
    <View onPointerEnter={handlePointerEnter} onPointerLeave={handlePointerLeave}>
      <PressHighlight
        accessibilityRole={hasExplicitLabel && platformIsWeb ? undefined : "button"}
        accessibilityLabel={hasExplicitLabel ? header.label : undefined}
        accessibilityState={accessibilityState}
        aria-expanded={!header.collapsed}
        style={rowStyle}
        highlightStyle={surfaceStyles.selected}
        onHighlightChange={setIsHighlighted}
        onPressIn={draggable ? handlePressIn : undefined}
        onPress={handlePress}
        testID={header.testID}
      >
        <GroupHeaderBody
          header={header}
          isHovered={isHovered}
          backdrop={backdrop}
          isArchiving={false}
          onBeforeCreateNavigate={onBeforeCreateNavigate}
        />
      </PressHighlight>
    </View>
  );

  return draggable ? <DragHandle variant="container">{headerButton}</DragHandle> : headerButton;
}

function GroupHeaderBody({
  header,
  isHovered,
  backdrop,
  isArchiving,
  onBeforeCreateNavigate,
  trailingAction = null,
}: {
  header: Header;
  isHovered: boolean;
  backdrop: SidebarSurfaceBackdrop;
  isArchiving: boolean;
  onBeforeCreateNavigate?: () => void;
  /** A project's own control before its create button, such as the fork's itsaplan button. */
  trailingAction?: ReactNode;
}) {
  const { t } = useTranslation();
  const revealsWithoutHover = useRevealsWithoutHover();
  const isTouchSizing = controlSizingForLayout(useIsCompactFormFactor()) === "touch";

  const stores = useSidebarModelStores();
  const create = header.create;
  const handleCreate = useCallback(() => {
    if (!create) return;
    navigateToCreateTarget(create, stores.selectionStore.getRawServerId(), onBeforeCreateNavigate);
  }, [create, onBeforeCreateNavigate, stores]);

  const showInlineChevron =
    header.chevron === "afterTitle" || (header.chevron === "adaptive" && isTouchSizing);
  const showTrailingChevron =
    header.chevron === "trailing" || (header.chevron === "adaptive" && !isTouchSizing);
  const hasTrailingActions = create !== null || showTrailingChevron || trailingAction !== null;

  let createAccessibilityLabel = "";
  if (create) {
    createAccessibilityLabel =
      create.kind === "inProject"
        ? t("sidebar.workspace.actions.createWorkspaceFor", { projectName: create.displayName })
        : t("sidebar.noProject.createWorkspace");
  }

  return (
    <>
      <View style={styles.groupHeaderLeft}>
        {header.mark ? (
          <GroupHeaderMark
            mark={header.mark}
            title={header.title}
            backdrop={backdrop}
            isArchiving={isArchiving}
          />
        ) : null}
        <View style={styles.titleGroup}>
          <Text style={sidebarGroupStyles.name} numberOfLines={1}>
            {header.title}
          </Text>
          {showInlineChevron ? (
            <SidebarInlineChevron
              collapsed={header.collapsed}
              testID={header.inlineChevronTestID}
            />
          ) : null}
        </View>
      </View>
      {hasTrailingActions ? (
        <View style={sidebarGroupStyles.trailingActions}>
          {trailingAction}
          {create ? (
            <SidebarGroupNewWorkspaceButton
              accessibilityLabel={createAccessibilityLabel}
              onPress={handleCreate}
              visible={isHovered || revealsWithoutHover}
              testID={create.testID}
            />
          ) : null}
          {showTrailingChevron ? <SidebarGroupChevron collapsed={header.collapsed} /> : null}
        </View>
      ) : null}
    </>
  );
}

function GroupHeaderMark({
  mark,
  title,
  backdrop,
  isArchiving,
}: {
  mark: Mark;
  title: string;
  backdrop: SidebarSurfaceBackdrop;
  isArchiving: boolean;
}) {
  switch (mark.kind) {
    case "icon":
      return (
        <ProjectLeadingVisual
          displayName={title}
          iconDataUri={mark.uri}
          statusBucket={mark.status}
          projectViewKey={mark.viewKey}
          backdrop={backdrop}
          isArchiving={isArchiving}
        />
      );
    case "folder":
      return (
        <View style={styles.leadingVisualSlot}>
          <DensityIcon icon={NoProjectFolderIcon} size="md" color="foregroundMuted" />
        </View>
      );
    case "bucket":
      return (
        <View style={styles.leadingVisualSlot}>
          <StatusBucketIcon bucket={mark.bucket} />
        </View>
      );
  }
}

function StatusBucketIcon({ bucket }: { bucket: StatusBucket }) {
  switch (bucket) {
    case "needs_input":
      return <ThemedCircleAlert uniProps={needsInputGroupIconProps} />;
    case "failed":
      return <ThemedCircleX uniProps={failedGroupIconProps} />;
    case "attention":
      return <ThemedCircleCheck uniProps={attentionGroupIconProps} />;
    case "running":
      return <ThemedHalfCircle uniProps={runningGroupIconProps} />;
    case "waiting":
      return <ThemedWaitingRingIcon uniProps={waitingGroupIconProps} />;
    case "done":
      return <ThemedCircleCheck uniProps={mutedGroupIconProps} />;
  }
}

/** Opens the project's itsaplan board, embedded in the itsaplan screen. */
function ProjectItsaplanButton({
  projectKey,
  displayName,
  visible,
  testID,
}: {
  projectKey: string;
  displayName: string;
  visible: boolean;
  testID: string;
}) {
  const { t } = useTranslation();
  const pressableStyle = useCallback(
    () => [itsaplanStyles.button, !visible && itsaplanStyles.hidden],
    [visible],
  );
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      // The header behind it folds the group.
      event.stopPropagation();
      if (projectKey) {
        setItsaplanSelectedProject(projectKey);
        navigateItsaplanEmbedProject(projectKey);
      }
      router.replace(buildItsaplanRoute({ project: projectKey }));
    },
    [projectKey],
  );
  const handleHoverIn = useCallback(() => {
    if (projectKey) prefetchItsaplanProject(projectKey);
  }, [projectKey]);

  return (
    <View style={itsaplanStyles.slot} pointerEvents={visible ? "auto" : "none"}>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild disabled={!visible}>
          <PressHighlight
            style={pressableStyle}
            onPress={handlePress}
            onHoverIn={handleHoverIn}
            accessibilityRole={platformIsWeb ? undefined : "button"}
            accessibilityLabel={t("sidebar.workspace.actions.openItsaplanFor", {
              projectName: displayName,
            })}
            testID={testID}
          >
            {({ hovered, pressed }) => (
              <View
                style={[
                  itsaplanStyles.visual,
                  (Boolean(hovered) || pressed) && itsaplanStyles.visualHovered,
                ]}
              >
                <ThemedSquareKanban
                  size={14}
                  uniProps={
                    hovered || pressed ? foregroundColorMapping : foregroundMutedColorMapping
                  }
                />
              </View>
            )}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{t("sidebar.sections.itsaplan")}</Text>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

function ProjectMenuItems({
  menu,
  projectViewKey,
  settingsTarget,
  projectPath,
  onRemoveProject,
  removeProjectStatus,
}: {
  menu: ProjectHeaderMenu;
  projectViewKey: string;
  settingsTarget: { serverId: string; projectId: string } | null;
  projectPath: string;
  onRemoveProject: () => void;
  removeProjectStatus: "idle" | "pending" | "success";
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const localDaemonServerId = useLocalDaemonServerId();
  const stores = useSidebarModelStores();
  const setPendingScope = useHistoryAskStore((state) => state.setPendingScope);
  const handleAskHistory = useCallback(() => {
    // Read at press time: the project's workspaces, unfiltered, without subscribing every header.
    const project = stores.displayStore
      .getSnapshot()
      .allProjects.find((entry) => entry.viewKey === menu.viewKey);
    const hostServerId = menu.hosts[0]?.serverId ?? project?.workspaces[0]?.serverId ?? null;
    if (!hostServerId) {
      toast.error(t("sidebar.project.toasts.hostDisconnected"));
      return;
    }
    const workspacesOnHost = (project?.workspaces ?? []).filter(
      (workspace) => workspace.serverId === hostServerId,
    );
    try {
      const scope = resolveProjectScope({
        serverId: hostServerId,
        projectId: menu.viewKey,
        displayName: menu.projectName,
        workspaces: workspacesOnHost.map((workspace) => ({
          id: workspace.workspaceId,
          cwd: workspace.workspaceDirectory ?? workspace.projectRootPath ?? "",
          projectId: workspace.projectViewKey,
          displayName: workspace.name,
        })),
      });
      setPendingScope(scope);
      router.navigate(buildSessionsRoute());
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("sidebar.project.toasts.hostDisconnected"),
      );
    }
  }, [menu, setPendingScope, stores, t, toast]);
  const handleOpenProjectSettings = useCallback(() => {
    if (!settingsTarget) return;
    router.navigate(buildProjectSettingsRoute(settingsTarget.serverId, settingsTarget.projectId));
  }, [settingsTarget]);
  const canOpenInNewWindow = getIsElectron() && projectPath.trim().length > 0;
  const handleOpenInNewWindow = useCallback(() => {
    const trimmedPath = projectPath.trim();
    if (trimmedPath.length === 0) return;
    void getDesktopHost()
      ?.window?.openNew?.({ pendingOpenProjectPath: trimmedPath })
      ?.catch((error) => {
        console.warn("[sidebar] openNew failed", error);
        toast.error(t("sidebar.project.actions.openNewWindowFailed"));
      });
  }, [projectPath, t, toast]);

  return (
    <>
      {settingsTarget ? (
        <ContextMenuItem
          testID={`sidebar-project-menu-open-settings-${projectViewKey}`}
          leading={settingsLeadingIcon}
          onSelect={handleOpenProjectSettings}
        >
          {t("sidebar.project.actions.openSettings")}
        </ContextMenuItem>
      ) : null}
      {canOpenInNewWindow ? (
        <ContextMenuItem
          testID={`sidebar-project-menu-open-new-window-${projectViewKey}`}
          leading={openInNewWindowLeadingIcon}
          onSelect={handleOpenInNewWindow}
        >
          {t("sidebar.project.actions.openNewWindow")}
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem
        testID={`sidebar-project-menu-ask-history-${projectViewKey}`}
        leading={askHistoryLeadingIcon}
        onSelect={handleAskHistory}
      >
        {t("sidebar.project.actions.askHistory")}
      </ContextMenuItem>
      <OpenInFileManagerMenuItem
        serverId={localDaemonServerId}
        surface="context"
        path={projectPath}
        testID={`sidebar-project-menu-open-folder-${projectViewKey}`}
      />
      <ContextMenuItem
        testID={`sidebar-project-menu-remove-${projectViewKey}`}
        leading={trash2LeadingIcon}
        status={removeProjectStatus}
        pendingLabel={t("sidebar.project.actions.removing")}
        onSelect={onRemoveProject}
      >
        {t("sidebar.project.actions.remove")}
      </ContextMenuItem>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  displayMenuRailSlot: sectionActionSlot(SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE),
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  groupHeaderWithMenu: {
    position: "relative",
    justifyContent: "space-between",
  },
  groupHeaderRevealed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  groupHeaderDragging: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    transform: [{ scale: 1.02 }],
    zIndex: 3,
    ...theme.shadow.md,
  },
  groupHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  leadingVisualSlot: {
    position: "relative",
    width: densityIconBox("md"),
    height: densityIconBox("md"),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
}));

// Sized like the group's New workspace button beside it.
const itsaplanStyles = StyleSheet.create((theme) => ({
  slot: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  button: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  visual: {
    width: bySizing({ touch: 28, pointer: 24 }),
    height: bySizing({ touch: 28, pointer: 24 }),
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  visualHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  hidden: {
    opacity: 0,
  },
}));
