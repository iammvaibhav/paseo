import { useCallback, useMemo, useReducer } from "react";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import {
  resolveComposerAttachmentSubmitFormat,
  splitComposerAttachmentsForSubmit,
} from "@/composer/attachments/submit";
import { SubmitErrorShownByCaller } from "@/composer/submit";
import { isActiveCreateFlowForDraft, useCreateFlowStore } from "@/stores/create-flow-store";
import { handoffCreatedAgentMessageSubmission } from "@/composer/submission/writer";
import { useSessionStore } from "@/stores/session-store";
import {
  beginPendingAgentLoaderSpan,
  clearPendingAgentLoaderSpan,
  resolvePendingAgentLoaderSpan,
} from "@/utils/agent-loader-span";
import { createUserMessage, generateMessageId } from "@/types/stream";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

interface CreateAttempt {
  clientMessageId: string;
  text: string;
  timestamp: Date;
  images?: AttachmentMetadata[];
  attachments?: AgentAttachment[];
}

type DraftAgentMachineState<TDraftAgent> =
  | { tag: "draft"; errorMessage: string }
  | { tag: "creating"; attempt: CreateAttempt; draftAgent: TDraftAgent };

type DraftAgentMachineEvent<TDraftAgent> =
  | { type: "DRAFT_SET_ERROR"; message: string }
  | { type: "DISMISS_ERROR" }
  | { type: "SUBMIT"; attempt: CreateAttempt; draftAgent: TDraftAgent }
  | { type: "CREATE_FAILED" };

function assertNever(value: never): never {
  throw new Error(`Unhandled state: ${JSON.stringify(value)}`);
}

function reducer<TDraftAgent>(
  state: DraftAgentMachineState<TDraftAgent>,
  event: DraftAgentMachineEvent<TDraftAgent>,
): DraftAgentMachineState<TDraftAgent> {
  switch (event.type) {
    case "DRAFT_SET_ERROR": {
      if (state.tag !== "draft") {
        return state;
      }
      return { ...state, errorMessage: event.message };
    }
    case "DISMISS_ERROR": {
      // A remounted view can still be "creating" here while it shows the shared failure.
      return { tag: "draft", errorMessage: "" };
    }
    case "SUBMIT": {
      return { tag: "creating", attempt: event.attempt, draftAgent: event.draftAgent };
    }
    case "CREATE_FAILED": {
      if (state.tag !== "creating") {
        return state;
      }
      // The shared attempt holds the request failure.
      return { tag: "draft", errorMessage: "" };
    }
    default:
      return assertNever(event);
  }
}

function prepareCreateAttempt<TDraftAgent>(
  attempt: CreateAttempt,
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent,
): DraftAgentMachineState<TDraftAgent> {
  try {
    return { tag: "creating", attempt, draftAgent: buildDraftAgent(attempt) };
  } catch (error) {
    return { tag: "draft", errorMessage: error instanceof Error ? error.message : String(error) };
  }
}

interface CreateRequestResult<TCreateResult> {
  agentId: string | null;
  result: TCreateResult;
}

interface SubmitContext {
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
  startVoiceMode?: boolean;
}

function buildCreateAttemptFromInput(input: {
  draftId?: string;
  text: string;
  attachments: ComposerAttachment[];
  serverId: string;
  allowEmptyText: boolean;
  initialPromptRequiredMessage: string;
}): CreateAttempt {
  const trimmedPrompt = input.text.trim();
  const supportsForgeSearch =
    useSessionStore.getState().sessions[input.serverId]?.serverInfo?.features?.forgeSearch === true;
  const wirePayload = splitComposerAttachmentsForSubmit(input.attachments, {
    format: resolveComposerAttachmentSubmitFormat({
      supportsForgeAttachments: supportsForgeSearch,
    }),
  });
  const images = wirePayload.images;
  const hasAttachmentContent = images.length > 0 || wirePayload.attachments.length > 0;
  if (!trimmedPrompt && !hasAttachmentContent && !input.allowEmptyText) {
    throw new Error(input.initialPromptRequiredMessage);
  }
  return {
    clientMessageId: input.draftId ? `${input.draftId}:initial-message` : generateMessageId(),
    text: trimmedPrompt,
    timestamp: new Date(),
    ...(images && images.length > 0 ? { images } : {}),
    ...(wirePayload.attachments.length > 0 ? { attachments: wirePayload.attachments } : {}),
  };
}

interface CreateRequestContext {
  attempt: CreateAttempt;
  text: string;
  images?: AttachmentMetadata[];
  attachments?: AgentAttachment[];
  cwd: string;
}

interface UseDraftAgentCreateFlowOptions<TDraftAgent, TCreateResult> {
  draftId: string;
  getPendingServerId: () => string | null;
  initialAttempt?: CreateAttempt | null;
  allowEmptyText?: boolean;
  validateBeforeSubmit?: (ctx: SubmitContext) => string | null;
  onBeforeSubmit?: (ctx: CreateRequestContext) => Promise<void> | void;
  onCreateStart?: () => void;
  createRequest: (ctx: CreateRequestContext) => Promise<CreateRequestResult<TCreateResult>>;
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent;
  onCreateSuccess: (ctx: { result: TCreateResult; attempt: CreateAttempt }) => Promise<void> | void;
  onCreateError?: (error: Error) => void;
}

export function useDraftAgentCreateFlow<TDraftAgent, TCreateResult>({
  draftId,
  getPendingServerId,
  initialAttempt = null,
  allowEmptyText = false,
  validateBeforeSubmit,
  onBeforeSubmit,
  onCreateStart,
  createRequest,
  buildDraftAgent,
  onCreateSuccess,
  onCreateError,
}: UseDraftAgentCreateFlowOptions<TDraftAgent, TCreateResult>) {
  const { t } = useTranslation();
  const [localMachine, dispatch] = useReducer(
    reducer<TDraftAgent>,
    initialAttempt,
    (attempt): DraftAgentMachineState<TDraftAgent> =>
      attempt
        ? prepareCreateAttempt(attempt, buildDraftAgent)
        : {
            tag: "draft",
            errorMessage: "",
          },
  );

  const pending = useCreateFlowStore((state) => state.pendingByDraftId[draftId]);
  // Remounts can precede model hydration. Rebuild the preview when its inputs
  // arrive, and observe the original request's failure through shared state.
  const machine = useMemo<DraftAgentMachineState<TDraftAgent>>(() => {
    if (pending?.lifecycle === "abandoned") {
      // Request failures live on the attempt; input errors raised since then are local.
      const localError = localMachine.tag === "draft" ? localMachine.errorMessage : "";
      return { tag: "draft", errorMessage: pending.errorMessage ?? localError };
    }
    if (pending?.lifecycle === "active" && localMachine.tag === "draft" && initialAttempt) {
      return prepareCreateAttempt(initialAttempt, buildDraftAgent);
    }
    return localMachine;
  }, [pending, localMachine, initialAttempt, buildDraftAgent]);

  const setPendingCreateAttempt = useCreateFlowStore((state) => state.setPending);
  const updatePendingAgentId = useCreateFlowStore((state) => state.updateAgentId);
  const markPendingCreateLifecycle = useCreateFlowStore((state) => state.markLifecycle);
  const dismissPendingCreateError = useCreateFlowStore((state) => state.dismissError);
  const formErrorMessage = machine.tag === "draft" ? machine.errorMessage : "";
  const isSubmitting = machine.tag === "creating";

  const draftAgent = machine.tag === "creating" ? machine.draftAgent : null;
  const rejectSubmission = useCallback((message: string): never => {
    dispatch({ type: "DRAFT_SET_ERROR", message });
    throw new SubmitErrorShownByCaller(message);
  }, []);
  const dismissFormError = useCallback(() => {
    dispatch({ type: "DISMISS_ERROR" });
    dismissPendingCreateError({ draftId });
  }, [dismissPendingCreateError, draftId]);
  const startCreateAttempt = useCallback(
    (attempt: CreateAttempt) => {
      const prepared = prepareCreateAttempt(attempt, buildDraftAgent);
      if (prepared.tag === "draft") {
        return rejectSubmission(prepared.errorMessage);
      }
      dispatch({ type: "SUBMIT", attempt, draftAgent: prepared.draftAgent });
    },
    [buildDraftAgent, rejectSubmission],
  );

  const runCreateAttempt = useCallback(
    async ({ attempt, cwd }: { attempt: CreateAttempt; cwd: string }) => {
      const pendingServerId = getPendingServerId();
      if (!pendingServerId) {
        return rejectSubmission(t("composer.errors.noHostSelected"));
      }

      beginPendingAgentLoaderSpan(pendingServerId, attempt.clientMessageId, "create");

      try {
        await onBeforeSubmit?.({
          attempt,
          text: attempt.text,
          images: attempt.images,
          attachments: attempt.attachments,
          cwd,
        });
        const createResult = await createRequest({
          attempt,
          text: attempt.text,
          images: attempt.images,
          attachments: attempt.attachments,
          cwd,
        });

        if (createResult.agentId) {
          const createdSnapshot = createResult.result as { status?: string } | null | undefined;
          resolvePendingAgentLoaderSpan(
            pendingServerId,
            attempt.clientMessageId,
            createResult.agentId,
            createdSnapshot?.status === "running",
          );
          updatePendingAgentId({ draftId, agentId: createResult.agentId });
          handoffCreatedAgentMessageSubmission(
            pendingServerId,
            createResult.agentId,
            createUserMessage({
              clientMessageId: attempt.clientMessageId,
              text: attempt.text,
              timestamp: attempt.timestamp,
              images: attempt.images,
              attachments: attempt.attachments,
            }),
          );
          markPendingCreateLifecycle({ draftId, lifecycle: "sent" });
        } else {
          clearPendingAgentLoaderSpan(pendingServerId, attempt.clientMessageId);
        }

        await onCreateSuccess({ result: createResult.result, attempt });
      } catch (error) {
        const resolved =
          error instanceof Error ? error : new Error(t("composer.errors.failedToCreateAgent"));
        dispatch({ type: "CREATE_FAILED" });
        markPendingCreateLifecycle({
          draftId,
          lifecycle: "abandoned",
          errorMessage: resolved.message,
        });
        clearPendingAgentLoaderSpan(pendingServerId, attempt.clientMessageId);
        onCreateError?.(resolved);
        throw new SubmitErrorShownByCaller(resolved.message, { cause: error });
      }
    },
    [
      createRequest,
      draftId,
      getPendingServerId,
      markPendingCreateLifecycle,
      onBeforeSubmit,
      onCreateError,
      onCreateSuccess,
      rejectSubmission,
      t,
      updatePendingAgentId,
    ],
  );

  const handleCreateFromInput = useCallback(
    async ({ text, attachments, cwd, startVoiceMode }: SubmitContext) => {
      const existing = useCreateFlowStore.getState().pendingByDraftId[draftId];
      if (
        isSubmitting ||
        isActiveCreateFlowForDraft({ pending: existing, serverId: getPendingServerId(), draftId })
      ) {
        throw new Error(t("composer.errors.alreadyLoading"));
      }

      // A new submission replaces the previous failure, including one held in the shared store.
      dismissFormError();
      const pendingServerId = getPendingServerId();
      if (!pendingServerId) {
        return rejectSubmission(t("composer.errors.noHostSelected"));
      }

      let attempt: CreateAttempt;
      try {
        attempt = buildCreateAttemptFromInput({
          draftId,
          text,
          attachments,
          serverId: pendingServerId,
          allowEmptyText,
          initialPromptRequiredMessage: t("composer.errors.initialPromptRequired"),
        });
      } catch (error) {
        return rejectSubmission(
          error instanceof Error ? error.message : t("composer.errors.initialPromptRequired"),
        );
      }

      const validationError = validateBeforeSubmit?.({
        text: attempt.text,
        attachments,
        cwd,
        ...(startVoiceMode ? { startVoiceMode: true } : {}),
      });
      if (validationError) {
        return rejectSubmission(validationError);
      }

      startCreateAttempt(attempt);
      setPendingCreateAttempt({
        draftId,
        serverId: pendingServerId,
        agentId: null,
        clientMessageId: attempt.clientMessageId,
        text: attempt.text,
        timestamp: attempt.timestamp.getTime(),
        ...(attempt.images && attempt.images.length > 0 ? { images: attempt.images } : {}),
        ...(attempt.attachments && attempt.attachments.length > 0
          ? { attachments: attempt.attachments }
          : {}),
        ...(startVoiceMode ? { startVoiceMode: true } : {}),
      });

      onCreateStart?.();
      await runCreateAttempt({ attempt, cwd });
    },
    [
      allowEmptyText,
      dismissFormError,
      draftId,
      getPendingServerId,
      isSubmitting,
      onCreateStart,
      rejectSubmission,
      runCreateAttempt,
      setPendingCreateAttempt,
      startCreateAttempt,
      t,
      validateBeforeSubmit,
    ],
  );

  const continueCreateFromAttempt = useCallback(
    async ({ attempt, cwd }: { attempt: CreateAttempt; cwd: string }) => {
      if (!isSubmitting) {
        startCreateAttempt(attempt);
      }
      await runCreateAttempt({ attempt, cwd });
    },
    [isSubmitting, runCreateAttempt, startCreateAttempt],
  );

  return {
    machine,
    formErrorMessage,
    dismissFormError,
    isSubmitting,
    draftAgent,
    handleCreateFromInput,
    continueCreateFromAttempt,
  };
}

export type { CreateAttempt as DraftCreateAttempt };
