import { useMemo, type PropsWithChildren, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useWindowDimensions } from "react-native";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Folder from "lucide-react-native/icons/folder";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import {
  HoverCardCopyableInfoRow,
  HoverCardHeading,
  HoverCardHostRow,
  HoverCardInfoRow,
  SidebarRowHoverCard,
} from "@/components/workspace-hover-card";
import { WatchSummary } from "@/agent-watches/watch-details";
import { FloatingScrollView } from "@/components/ui/floating";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { useSessionStore } from "@/stores/session-store";
import { shortenPath } from "@/utils/shorten-path";

const ThemedChevron = withUnistyles(ChevronRight, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedFolder = withUnistyles(Folder);
const ThemedFolderGit2 = withUnistyles(FolderGit2);

/** The sidebar agent row's hover card: the same card a workspace row opens, about the agent. */
export function SidebarAgentHoverCard({
  agent,
  title,
  disabled,
  onOpenWatches,
  children,
}: PropsWithChildren<{
  agent: AggregatedAgent;
  title: string;
  disabled: boolean;
  onOpenWatches: () => void;
}>): ReactNode {
  const content = useMemo(
    () => (
      <SidebarAgentHoverCardContent agent={agent} title={title} onOpenWatches={onOpenWatches} />
    ),
    [agent, title, onOpenWatches],
  );
  return (
    <SidebarRowHoverCard
      disabled={disabled}
      accessibilityLabel={title}
      testID="sidebar-agent-hover-card"
      content={content}
    >
      {children}
    </SidebarRowHoverCard>
  );
}

function SidebarAgentHoverCardContent({
  agent,
  title,
  onOpenWatches,
}: {
  agent: AggregatedAgent;
  title: string;
  onOpenWatches: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  // Leave room for both anchor margins and the card's top inset and border.
  const viewport = useMemo(() => ({ maxHeight: Math.max(0, height - 32) }), [height]);
  // Selects a string so the card only re-renders when the label itself changes.
  const workspaceLabel = useSessionStore((state) => {
    if (!agent.workspaceId) return null;
    const workspace = state.sessions[agent.serverId]?.workspaces.get(agent.workspaceId);
    if (!workspace) return null;
    return workspace.title?.trim() || workspace.name;
  });

  return (
    <FloatingScrollView style={viewport} keyboardShouldPersistTaps="handled">
      <HoverCardHeading
        title={title}
        description={agent.shortDescription ?? null}
        titleTestID="hover-card-agent-title"
        descriptionTestID="hover-card-agent-description"
      />
      <HoverCardHostRow serverId={agent.serverId} testID="hover-card-agent-host" />
      {workspaceLabel ? (
        <HoverCardInfoRow
          icon={ThemedFolderGit2}
          value={workspaceLabel}
          testID="hover-card-agent-workspace"
        />
      ) : null}
      {agent.cwd ? (
        <HoverCardCopyableInfoRow
          icon={ThemedFolder}
          value={shortenPath(agent.cwd)}
          copyValue={agent.cwd}
          copyLabel={t("workspace.hoverCard.copyPath")}
          testID="hover-card-agent-cwd"
        />
      ) : null}
      {agent.watches ? (
        <PressHighlight
          style={styles.watches}
          highlightStyle={styles.pressed}
          accessibilityRole="button"
          accessibilityLabel={t("watches.open", { agent: title })}
          onPress={onOpenWatches}
          testID="sidebar-open-watches"
        >
          <WatchSummary watches={agent.watches} />
          <ThemedChevron size={14} />
        </PressHighlight>
      ) : null}
    </FloatingScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  watches: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingTop: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  pressed: { backgroundColor: theme.colors.interactionHighlight },
}));
