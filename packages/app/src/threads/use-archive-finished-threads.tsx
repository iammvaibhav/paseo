import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DocThreadState } from "@getpaseo/protocol/doc-threads/state";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { ActionUndoToast } from "@/components/ui/action-undo-toast";
import { useToast } from "@/contexts/toast-context";
import { useStableEvent } from "@/hooks/use-stable-event";
import { createArchiveFinished } from "@/subagents/archive-finished";
import { useArchiveFinishedRows } from "@/subagents/use-archive-finished";
import { WORKSPACE_ARCHIVE_UNDO_WINDOW_MS } from "@/workspace/archive-undo";
import type { ChatThreads } from "./context";

interface ThreadWithState {
  thread: DocThread;
  state: DocThreadState;
}

interface ArchivedThreads {
  archivedIds: string[];
  errors: unknown[];
  retryableFailureIds: Set<string>;
}

/** The host decides for each thread, so one that has begun again since the list was drawn stays. */
async function archiveThreads(
  threads: readonly Pick<DocThread, "id">[],
  closeIfFinished: (threadId: string) => Promise<boolean>,
): Promise<ArchivedThreads> {
  const results = await Promise.allSettled(threads.map(({ id }) => closeIfFinished(id)));
  const outcome: ArchivedThreads = { archivedIds: [], errors: [], retryableFailureIds: new Set() };
  results.forEach((result, index) => {
    const { id } = threads[index]!;
    if (result.status === "rejected") {
      outcome.errors.push(result.reason);
      outcome.retryableFailureIds.add(id);
    } else if (result.value) {
      outcome.archivedIds.push(id);
    }
  });
  return outcome;
}

/** No list shows closed threads, so this is the way back to them. */
function ThreadsArchivedToast({
  threadIds,
  setClosed,
}: {
  threadIds: readonly string[];
  setClosed: ChatThreads["setClosed"];
}) {
  const { t } = useTranslation();
  const undo = useCallback(() => {
    for (const threadId of threadIds) void setClosed(threadId, false);
  }, [setClosed, threadIds]);
  return (
    <ActionUndoToast
      message={t("threads.archived", { count: threadIds.length })}
      undoLabel={t("workspace.tabs.toasts.undoArchive")}
      undoTestID="threads-archived-undo"
      onUndo={undo}
    />
  );
}

export function useArchiveFinishedThreads(
  chat: ChatThreads | null,
  threads: readonly ThreadWithState[],
) {
  const toast = useToast();
  const archive = useStableEvent(async (rows: readonly ThreadWithState[]) => {
    const { archivedIds, ...failed } = await archiveThreads(
      rows.map(({ thread }) => thread),
      async (threadId) => (await chat?.closeIfFinished(threadId)) ?? false,
    );
    if (chat && archivedIds.length > 0) {
      toast.show(<ThreadsArchivedToast threadIds={archivedIds} setClosed={chat.setClosed} />, {
        layout: "action",
        durationMs: WORKSPACE_ARCHIVE_UNDO_WINDOW_MS,
      });
    }
    return { outcome: archivedIds, ...failed };
  });
  const reportError = useStableEvent((error: unknown) =>
    toast.error(error instanceof Error ? error.message : String(error)),
  );
  const archiveFinished = useMemo(
    () =>
      createArchiveFinished<ThreadWithState, string[]>([], {
        // Without `finished` the host would close a thread that has begun again.
        isFinished: ({ state, thread }) => state === "read" && thread.finished === true,
        identity: ({ thread }) => thread.id,
        archive,
        reportError,
      }),
    [archive, reportError],
  );
  return useArchiveFinishedRows(archiveFinished, threads);
}
