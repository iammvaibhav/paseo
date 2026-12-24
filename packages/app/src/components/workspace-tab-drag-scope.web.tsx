import { useCallback, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { WorkspaceTabDragContext } from "./workspace-tab-drag-context";
import { WorkspaceTabDragGhost } from "./workspace-tab-drag-ghost";
import {
  useWorkspaceTabDragSession,
  type WorkspaceTabDragContextInput,
  type WorkspaceTabDropRects,
} from "./workspace-tab-drag-session";
import type { WorkspaceRef } from "@/workspace/ref";
import { suspendBrowserSurfacePointerEvents } from "@/desktop/browser/resident-webviews";
import { getOverlayRoot } from "@/lib/overlay-root";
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

function resolveDragMoveRects(
  event: Pick<DragMoveEvent, "active" | "over"> | Pick<DragOverEvent, "active" | "over">,
): WorkspaceTabDropRects | null {
  const activeRect = event.active.rect.current.translated;
  const overRect = event.over?.rect;
  return activeRect && overRect ? { activeRect, overRect } : null;
}

const dropCollisionDetection: CollisionDetection = (args) => {
  const pointerHits = pointerWithin(args);
  const tabHits = pointerHits.filter(
    (entry) => entry.data?.droppableContainer.data.current?.kind === "workspace-tab",
  );
  if (tabHits.length > 0) {
    return tabHits;
  }

  const paneHits = pointerHits.filter(
    (entry) => entry.data?.droppableContainer.data.current?.kind === "split-pane-drop",
  );
  if (paneHits.length > 0) {
    return paneHits;
  }

  return closestCenter(args);
};

// The overlay root ignores the pointer; the dragged tab keeps it so nothing under it hovers.
const DRAG_OVERLAY_STYLE = { pointerEvents: "auto" } as const;

interface WorkspaceTabDragScopeProps extends WorkspaceTabDragContextInput {
  children: ReactNode;
  workspace: WorkspaceRef;
}
export function WorkspaceTabDragScope({ children, ...input }: WorkspaceTabDragScopeProps) {
  const { context, session } = useWorkspaceTabDragSession(input);
  const { workspace, uiTabs } = input;
  const { activeDragTabId } = context;
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const isDraggingTab = activeDragTabId !== null;
  useEffect(() => {
    if (!isDraggingTab) return undefined;
    return suspendBrowserSurfacePointerEvents();
  }, [isDraggingTab]);

  const { t } = useTranslation();
  const toast = useToast();
  const agentTabDropTracking = useAgentTabDropTracking();

  /** Drops onto a sidebar workspace row, which lives outside this DndContext. */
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

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      session.start(event.active.data.current);
      // An agent tab can also leave the workspace: dropped on a sidebar workspace row, it moves there.
      const tabId = session.getSnapshot().activeDragTabId;
      const target = tabId ? uiTabs.find((tab) => tab.tabId === tabId)?.target : undefined;
      if (tabId && target?.kind === "agent") {
        agentTabDropTracking.begin({
          serverId: workspace.serverId,
          sourceWorkspaceId: workspace.workspaceId,
          agentId: target.agentId,
          tabId,
        });
      }
    },
    [agentTabDropTracking, session, uiTabs, workspace],
  );
  const handleDragCancel = useCallback(() => {
    agentTabDropTracking.end();
    session.cancel();
  }, [agentTabDropTracking, session]);
  const handleDragMove = useCallback(
    (event: Pick<DragMoveEvent, "active" | "over"> | Pick<DragOverEvent, "active" | "over">) => {
      session.hover(event.over?.data.current, resolveDragMoveRects(event));
    },
    [session],
  );
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const tabId = session.getSnapshot().activeDragTabId;
      const sidebarDrop = agentTabDropTracking.end();
      // A sidebar workspace row wins over any in-workspace pane drop: the tab leaves this
      // workspace entirely.
      if (tabId && sidebarDrop) {
        session.cancel();
        void applySidebarWorkspaceDrop({
          agentId: sidebarDrop.drag.agentId,
          tabId,
          targetWorkspaceId: sidebarDrop.target.workspaceId,
          targetServerId: sidebarDrop.target.serverId,
        });
        return;
      }
      session.release(event.over?.data.current);
    },
    [agentTabDropTracking, applySidebarWorkspaceDrop, session],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={dropCollisionDetection}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragOver={handleDragMove}
      onDragCancel={handleDragCancel}
      onDragEnd={handleDragEnd}
    >
      <WorkspaceTabDragContext value={context}>{children}</WorkspaceTabDragContext>
      {/* Keep pointer moves and release in the document that owns the drag. */}
      {isDraggingTab && <style>{"iframe { pointer-events: none !important; }"}</style>}
      {createPortal(
        <DragOverlay dropAnimation={null} style={DRAG_OVERLAY_STYLE}>
          {activeDragTabId ? (
            <WorkspaceTabDragGhost tabId={activeDragTabId} uiTabs={uiTabs} workspace={workspace} />
          ) : null}
        </DragOverlay>,
        getOverlayRoot(),
      )}
    </DndContext>
  );
}
