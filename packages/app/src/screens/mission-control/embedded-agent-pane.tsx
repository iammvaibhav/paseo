import { useCallback, useEffect, useMemo, type ReactElement } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useShallow } from "zustand/react/shallow";
import { AgentStreamView } from "@/agent-stream/view";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { Composer } from "@/composer";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import { getActiveMessageSubmissions } from "@/composer/submission/model";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { ArchivedAgentCallout } from "@/components/archived-agent-callout";
import { useToast } from "@/contexts/toast-context";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { resolveSessionAgent } from "@/utils/agent-snapshots";
import { useSessionStore, selectAgentTurnPresentation } from "@/stores/session-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { createWorkspaceFileTabTarget, type WorkspaceFileOpenRequest } from "@/workspace/file-open";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import { filterMissionControlInspectorStream } from "./inspector-stream-filter";
import { useMissionControlVerbose } from "@/mission-control/use-mission-control-verbose";
import { ChatThreadsProvider } from "@/threads/context";

const EMPTY_STREAM_ITEMS: StreamItem[] = [];
const EMPTY_PERMISSION_LIST: PendingPermission[] = [];
const EMPTY_PERMISSIONS = new Map<string, PendingPermission>();

export interface EmbeddedAgentPaneProps {
  serverId: string;
  agentId: string;
  isFocused: boolean;
  viewedTimelineSourceId: string;
  submitButtonTestID?: string;
}

/** The inspector resolves the live stream and composer from the agent's session. */
export function EmbeddedAgentPane({
  serverId,
  agentId,
  isFocused,
  viewedTimelineSourceId,
  submitButtonTestID,
}: EmbeddedAgentPaneProps): ReactElement {
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const [verbose] = useMissionControlVerbose();

  const agent = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (!session) {
      return null;
    }
    return resolveSessionAgent(session, agentId);
  });

  const streamItems = useSessionStore(
    (state) => state.sessions[serverId]?.agentStreamTail.get(agentId) ?? EMPTY_STREAM_ITEMS,
  );
  const streamHead = useSessionStore(
    (state) => state.sessions[serverId]?.agentStreamHead.get(agentId) ?? EMPTY_STREAM_ITEMS,
  );
  const dictationTarget = useMemo(() => {
    const key = buildDraftStoreKey({ serverId, agentId });
    return { key, sendsTo: key, open: null };
  }, [serverId, agentId]);
  const visibleStreamItems = useMemo(
    () => filterMissionControlInspectorStream(streamItems, verbose),
    [streamItems, verbose],
  );
  const visibleStreamHead = useMemo(
    () => filterMissionControlInspectorStream(streamHead, verbose),
    [streamHead, verbose],
  );
  const turnPresentation = useSessionStore(
    useShallow((state) => selectAgentTurnPresentation(state.sessions[serverId], agentId)),
  );
  const pendingMessageSubmissions = useSessionStore(
    useShallow((state) =>
      getActiveMessageSubmissions(state.sessions[serverId]?.messageSubmissions.get(agentId)),
    ),
  );
  const pendingPermissionList = useSessionStore(
    useShallow((state) => {
      const allPending = state.sessions[serverId]?.pendingPermissions;
      if (!allPending) {
        return EMPTY_PERMISSION_LIST;
      }
      const filtered: PendingPermission[] = [];
      for (const permission of allPending.values()) {
        if (permission.agentId === agentId) {
          filtered.push(permission);
        }
      }
      return filtered.length > 0 ? filtered : EMPTY_PERMISSION_LIST;
    }),
  );
  const pendingPermissions = useMemo(() => {
    if (pendingPermissionList.length === 0) {
      return EMPTY_PERMISSIONS;
    }
    return new Map(pendingPermissionList.map((permission) => [permission.key, permission]));
  }, [pendingPermissionList]);
  const isAuthoritativeHistoryReady = useSessionStore(
    (state) => state.sessions[serverId]?.agentAuthoritativeHistoryApplied.get(agentId) === true,
  );
  const viewedTimelineSync = useSessionStore(
    (state) => state.sessions[serverId]?.viewedTimelineSync ?? null,
  );
  const setFocusedAgentId = useSessionStore((state) => state.setFocusedAgentId);

  useEffect(() => {
    if (!viewedTimelineSync) return;
    viewedTimelineSync.replaceVisibleAgentIds(viewedTimelineSourceId, [agentId]);
    return () => viewedTimelineSync.replaceVisibleAgentIds(viewedTimelineSourceId, []);
  }, [agentId, viewedTimelineSourceId, viewedTimelineSync]);

  useEffect(() => {
    if (!isFocused) return;
    setFocusedAgentId(serverId, agentId);
    return () => setFocusedAgentId(serverId, null);
  }, [agentId, isFocused, serverId, setFocusedAgentId]);

  // Composer draft (spec "Composer drafts"): keyed by the agent via the
  // shared draft store, so text survives navigation — and a target swap loads
  // that agent's own saved draft (live bug: raw useState reset the draft on
  // every navigation and agent swap).
  const agentDraft = useAgentInputDraft({
    draftKey: buildDraftStoreKey({ serverId, agentId }),
  });

  const olderHistory = useLoadOlderAgentHistory({ serverId, agentId, toast });
  const historyPagination = useMemo(
    () => ({
      hasOlder: olderHistory.hasOlder,
      isLoadingOlder: olderHistory.isLoadingOlder,
      progressKey: olderHistory.progressKey,
      onLoadOlder: olderHistory.loadOlder,
    }),
    [
      olderHistory.hasOlder,
      olderHistory.isLoadingOlder,
      olderHistory.loadOlder,
      olderHistory.progressKey,
    ],
  );

  const streamContext = useMemo<AgentScreenAgent>(
    () => ({
      serverId,
      id: agentId,
      provider: agent?.provider,
      status: agent?.status ?? "initializing",
      cwd: agent?.cwd ?? "~",
      workspaceId: agent?.workspaceId,
      capabilities: agent?.capabilities,
      currentModeId: agent?.currentModeId,
      model: agent?.model,
      thinkingOptionId: agent?.thinkingOptionId,
      effectiveThinkingOptionId: agent?.effectiveThinkingOptionId,
      runtimeInfo: agent?.runtimeInfo,
      options: agent?.options,
      controls: agent?.controls,
      lastError: agent?.lastError,
      projectPlacement: agent?.projectPlacement,
    }),
    [agent, agentId, serverId],
  );

  const handleOpenWorkspaceFile = useCallback(
    (request: WorkspaceFileOpenRequest) => {
      if (!agent?.workspaceId) {
        return;
      }
      navigateToWorkspace({
        serverId,
        workspaceId: agent.workspaceId,
        target: createWorkspaceFileTabTarget(request.location),
      });
    },
    [agent?.workspaceId, serverId],
  );

  const isArchived = agent ? Boolean(agent.archivedAt) : false;
  const composerCwd = agent?.cwd ?? "~";
  const composerContainerStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  const paneFocus = useMemo(
    () => createPaneFocusContextValue({ isWorkspaceFocused: isFocused, isPaneFocused: isFocused }),
    [isFocused],
  );

  const composerBlock = (
    <View style={composerContainerStyle}>
      {isArchived ? (
        <ArchivedAgentCallout serverId={serverId} agentId={agentId} />
      ) : (
        <Composer
          agentId={agentId}
          dictationTarget={dictationTarget}
          serverId={serverId}
          isPaneFocused={isFocused}
          textSource={agentDraft.textSource}
          onChangeText={agentDraft.editText}
          textReplacement={agentDraft.textReplacement}
          attachments={agentDraft.attachments}
          onChangeAttachments={agentDraft.setAttachments}
          cwd={composerCwd}
          getDraftRevision={agentDraft.getRevision}
          clearDraft={agentDraft.clear}
          submitButtonTestID={submitButtonTestID}
        />
      )}
    </View>
  );

  return (
    <PaneFocusProvider value={paneFocus}>
      <ChatThreadsProvider serverId={serverId} agentId={agentId} provider={agent?.provider ?? null}>
        <View style={styles.streamArea}>
          <AgentStreamView
            agentId={agentId}
            serverId={serverId}
            context={streamContext}
            streamItems={visibleStreamItems}
            streamHead={visibleStreamHead}
            pendingPermissions={pendingPermissions}
            pendingMessageSubmissions={pendingMessageSubmissions}
            turnPresentation={turnPresentation}
            isAuthoritativeHistoryReady={isAuthoritativeHistoryReady}
            toast={toast}
            onOpenWorkspaceFile={handleOpenWorkspaceFile}
            historyPagination={historyPagination}
          />
        </View>
        {composerBlock}
      </ChatThreadsProvider>
    </PaneFocusProvider>
  );
}

const styles = StyleSheet.create({
  streamArea: {
    flex: 1,
    minHeight: 0,
  },
});
