import { sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useAppSettings } from "@/hooks/use-settings";
import { useResourceSaver } from "@/hooks/use-resource-saver";
import type { SidebarWorkspaceTrailing } from "@/hooks/use-settings";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";

export type { SidebarWorkspaceTrailing };

/**
 * The slot to the right of a workspace title. Every row renderer asks the same question
 * so the kebab overlay geometry stays identical whether or not the slot is showing.
 *
 * "none" exists because the slot is the only thing competing with the title for width.
 */
export function useSidebarWorkspaceTrailing(): SidebarWorkspaceTrailing {
  const {
    settings: { sidebarWorkspaceTrailing },
  } = useAppSettings();
  const resourceSaver = useResourceSaver();
  return resourceSaver ? "none" : sidebarWorkspaceTrailing;
}

/** Whether the slot has anything to draw for this workspace under the current preference. */
export function hasSidebarWorkspaceTrailing({
  workspace,
  trailing,
}: {
  workspace: SidebarWorkspaceEntry;
  trailing: SidebarWorkspaceTrailing;
}): boolean {
  return trailing === "timestamp" && workspace.statusEnteredAt !== null;
}

export function SidebarWorkspaceTrailingContent({
  workspace,
  trailing,
  backdrop,
}: {
  workspace: SidebarWorkspaceEntry;
  trailing: SidebarWorkspaceTrailing;
  backdrop: SidebarSurfaceBackdrop;
}) {
  if (trailing === "timestamp" && workspace.statusEnteredAt) {
    return <WorkspaceTimestamp enteredAt={workspace.statusEnteredAt} backdrop={backdrop} />;
  }
  return null;
}

/**
 * Its own component so the clock stops here. `useCompactTimeAgo` holds state, and state
 * re-renders the component that owns it — keeping that component down to a single `<Text>` is
 * what stops a minute tick from reaching the row, the list, or the diff stat next door.
 */
export function WorkspaceTimestamp({
  enteredAt,
  backdrop,
}: {
  enteredAt: Date;
  backdrop: SidebarSurfaceBackdrop;
}) {
  const label = useCompactTimeAgo(enteredAt);
  const isHovered = backdrop === "surfaceSidebarHover" || backdrop === "surfaceHover";
  const isSelected = backdrop === "surfaceSidebarSelected" || backdrop === "surfaceSelected";
  return (
    <Text
      style={[styles.timestamp, isHovered && styles.hovered, isSelected && styles.selected]}
      numberOfLines={1}
      testID="sidebar-workspace-timestamp"
    >
      {label}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    // A step below the project title it shares the row with. The timestamp is the one thing here
    // you never came looking for, so it sits at the bottom of the muted ramp rather than tying
    // with the label naming the group.
    timestamp: {
      height: metrics.titleLine,
      lineHeight: metrics.titleLine,
      color: theme.colors.foregroundExtraMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
      flexShrink: 0,
    },
    hovered: { color: theme.colors.foregroundSidebarHover },
    selected: { color: theme.colors.foregroundSidebarSelected },
  };
});
