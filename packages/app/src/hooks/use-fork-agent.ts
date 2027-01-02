import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import type {
  AgentForkContextOptions,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceComposerAttachment } from "@/attachments/types";
import type { AssistantForkTarget } from "@/components/assistant-fork-menu";
import type { ToastApi } from "@/components/toast-host";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostFeature } from "@/runtime/host-features";
import { generateDraftId } from "@/stores/draft-keys";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import { toErrorMessage } from "@/utils/error-messages";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import type {
  WorkspaceDraftForkSource,
  WorkspaceDraftTabSetup,
  WorkspaceTabTarget,
} from "@/workspace-tabs/model";

/**
 * The subset of an agent record that a fork needs in order to seed the new
 * draft. Kept structural so both `AgentScreenAgent` (the agent-stream view's
 * live context) and the session store's `Agent` record satisfy it without a
 * projection step.
 */
export type ForkAgentSource = Pick<
  AgentScreenAgent,
  | "provider"
  | "cwd"
  | "currentModeId"
  | "model"
  | "thinkingOptionId"
  | "effectiveThinkingOptionId"
  | "runtimeInfo"
  | "options"
  | "projectPlacement"
>;

/**
 * Boundary marking where the forked context should stop. Omit it entirely to
 * fork the whole timeline *up to now* — including a partially streamed
 * in-flight turn. `buildAgentForkContextAttachment` walks back from the newest
 * timeline row when neither field is present, which is what makes mid-run
 * forking work.
 */
export type ForkAgentBoundary = Pick<
  AgentForkContextOptions,
  "boundaryCursor" | "boundaryMessageId"
>;

export interface ForkAgentRequest {
  agentId: string;
  agent: ForkAgentSource;
  workspaceId?: string;
  target: AssistantForkTarget;
  boundary?: ForkAgentBoundary;
  /**
   * Set for tab forks that submit through the fork RPC: the daemon carries the
   * history over at submit time. The chat-history pill preloaded by this hook
   * is a preview of it.
   */
  forkSource?: WorkspaceDraftForkSource;
}

export interface UseForkAgentInput {
  serverId: string;
  toast?: ToastApi | null;
  /** Read-only surfaces (provider subagent panes) must never fork. */
  readOnly?: boolean;
}

function buildChatHistoryAttachment(input: {
  draftId: string;
  serverId: string;
  agentId: string;
  payload: Awaited<ReturnType<DaemonClient["buildAgentForkContext"]>>;
  /** The host copies the agent's session, so the length limit of a rendered chat does not apply. */
  copiesSession: boolean;
  missingAttachmentMessage: string;
}): WorkspaceComposerAttachment {
  const { attachment } = input.payload;
  if (!attachment) {
    throw new Error(input.missingAttachmentMessage);
  }
  return {
    kind: "chat_history",
    id: `chat_history:${input.draftId}`,
    attachment: input.copiesSession ? { ...attachment, title: "Chat history" } : attachment,
    source: {
      serverId: input.serverId,
      agentId: input.agentId,
      boundaryMessageId: input.payload.boundaryMessageId,
      boundaryCursor: input.payload.boundaryCursor,
      itemCount: input.payload.itemCount,
    },
  };
}

/** The host forks an Oh My Pi agent from a copy of its session, not from the rendered chat. */
export function forkCopiesSession(agent: Pick<ForkAgentSource, "provider">): boolean {
  return agent.provider === "omp";
}

function buildForkDraftSetup(agent: ForkAgentSource): WorkspaceDraftTabSetup | undefined {
  if (!agent.provider) {
    return undefined;
  }

  return {
    provider: agent.provider,
    cwd: agent.cwd,
    modeId: agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    thinkingOptionId:
      agent.effectiveThinkingOptionId ??
      agent.runtimeInfo?.thinkingOptionId ??
      agent.thinkingOptionId ??
      null,
    providerOptions: { ...agent.options },
  };
}

/**
 * Where a fork into a new workspace starts. An agent whose workspace belongs to no project forks
 * into New workspace with no project, never into a project made from its directory.
 */
export function resolveForkNewWorkspace(input: {
  serverId: string;
  agent: ForkAgentSource;
  draftId: string;
  /** The host can create a workspace with no project. */
  hostCreatesWithNoProject: boolean;
}): { sourceDirectory: string | undefined; route: ReturnType<typeof buildNewWorkspaceRoute> } {
  const { agent } = input;
  // The fork starts where the agent is: with no project when its workspace has none.
  if (agent.projectPlacement === null) {
    return {
      sourceDirectory: undefined,
      route: buildNewWorkspaceRoute({
        serverId: input.serverId,
        draftId: input.draftId,
        noProject: input.hostCreatesWithNoProject,
      }),
    };
  }
  const sourceDirectory =
    agent.projectPlacement?.checkout?.cwd?.trim() || agent.cwd.trim() || undefined;
  return {
    sourceDirectory,
    route: buildNewWorkspaceRoute({
      serverId: input.serverId,
      sourceDirectory,
      displayName: agent.projectPlacement?.projectName,
      projectId: agent.projectPlacement?.projectKey,
      draftId: input.draftId,
    }),
  };
}

function buildForkDraftTabTarget(
  setup: WorkspaceDraftTabSetup | undefined,
  draftId: string,
  forkSource?: WorkspaceDraftForkSource,
): WorkspaceTabTarget {
  return {
    kind: "draft",
    draftId,
    ...(setup ? { setup } : {}),
    ...(forkSource ? { forkSource } : {}),
  };
}

/**
 * Shared fork driver behind both turn-footer fork affordances: the completed
 * turn's footer (which supplies a boundary pinned to that turn) and the
 * in-flight turn's footer next to the progress loader (which omits the boundary
 * so the fork captures the still-streaming response).
 */
export function useForkAgent(
  input: UseForkAgentInput,
): (request: ForkAgentRequest) => Promise<void> {
  const { serverId, toast, readOnly = false } = input;
  const { t } = useTranslation();
  const router = useRouter();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const supportsAgentForkContext = useHostFeature(serverId, "agentForkContext") && !readOnly;
  // COMPAT(agentFork): added in v0.1.108, remove gate after 2027-01-17.
  const supportsAgentFork = useHostFeature(serverId, "agentFork") && !readOnly;
  // COMPAT(projectlessWorkspaces): added in v0.22.0, remove gate after 2027-06-10.
  const hostCreatesWithNoProject = useHostFeature(serverId, "projectlessWorkspaces");

  return useStableEvent(async ({ agentId, agent, workspaceId, target, boundary, forkSource }) => {
    try {
      if (!supportsAgentForkContext) {
        toast?.error(t("message.actions.forkUnavailable"));
        return;
      }
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const draftSetup = buildForkDraftSetup(agent);
      const prepareForkDraft = async () => {
        const draftId = generateDraftId();
        const payload = await client.buildAgentForkContext(agentId, boundary);
        const attachment = buildChatHistoryAttachment({
          draftId,
          serverId,
          agentId,
          payload,
          copiesSession: Boolean(forkSource) && forkCopiesSession(agent),
          missingAttachmentMessage: t("message.actions.forkFailed"),
        });
        useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
          scopeKey: buildDraftWorkspaceAttachmentScopeKey(draftId),
          attachments: [attachment],
        });
        return draftId;
      };

      if (target === "tab") {
        // A forkSource draft submits through the fork RPC; without the RPC the
        // daemon would create a plain agent and drop the forked history.
        if (forkSource && !supportsAgentFork) {
          toast?.error(t("message.actions.forkUnavailable"));
          return;
        }
        if (!workspaceId) {
          throw new Error(t("message.actions.forkMissingWorkspace"));
        }
        const draftId = await prepareForkDraft();
        navigateToWorkspace({
          serverId,
          workspaceId,
          target: buildForkDraftTabTarget(draftSetup, draftId, forkSource),
        });
        return;
      }

      const draftId = await prepareForkDraft();
      const fork = resolveForkNewWorkspace({
        serverId,
        agent,
        draftId,
        hostCreatesWithNoProject,
      });
      if (draftSetup) {
        useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
          draftId,
          setup: draftSetup,
          sourceDirectory: fork.sourceDirectory,
        });
      }
      router.push(fork.route);
    } catch (error) {
      toast?.error(toErrorMessage(error) || t("message.actions.forkFailed"));
    }
  });
}
