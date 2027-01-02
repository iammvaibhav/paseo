import { useCallback, useMemo, useState } from "react";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { isOnSameText, rangeOf, visibleThreads, type ThreadLines } from "./lines";
import { useFileThreads, type FileThreads } from "./use-file-threads";

/** A file's comments as its source view shows them: the threads, and the one being written. */
export interface FileComments {
  model: FileThreads;
  visible: DocThread[];
  /** The lines a new comment is being written for. */
  composing: ThreadLines | null;
  compose(range: ThreadLines): void;
  /** Opens the thread these lines and words already have, else a new one. */
  composeOrContinue(range: ThreadLines, body?: string): void;
  cancelCompose(): void;
  /** The thread last picked from the list, and the line to scroll to for it. */
  target: { threadId: string; line: number; revision: number; takesCursor: boolean } | null;
  show(thread: DocThread, options?: { takesCursor: boolean }): void;
}

export function useFileComments(input: {
  serverId: string;
  cwd: string | null | undefined;
  path: string;
  content: string | null;
}): FileComments | null {
  const model = useFileThreads(input);
  const [composing, setComposing] = useState<ThreadLines | null>(null);
  const [target, setTarget] = useState<FileComments["target"]>(null);
  const cancelCompose = useCallback(() => setComposing(null), []);
  const show = useCallback((thread: DocThread, { takesCursor } = { takesCursor: false }) => {
    setTarget((previous) => ({
      threadId: thread.id,
      line: rangeOf(thread).endLine,
      revision: (previous?.revision ?? 0) + 1,
      takesCursor,
    }));
  }, []);
  const composeOrContinue = useCallback(
    async (range: ThreadLines, body?: string) => {
      if (!model) return;
      const existing = model.threads.findLast(
        (thread) => thread.status === "open" && isOnSameText(thread, range),
      );
      const recipient = model.recipients[0];
      if (existing) {
        setComposing(null);
        show(existing, { takesCursor: true });
        if (body) void model.reply(existing, body, { toFork: false });
      } else if (body && recipient) {
        const thread = await model.create({
          range,
          agentId: recipient.agentId,
          body,
          toFork: false,
        });
        if (thread) {
          setComposing(null);
          show(thread, { takesCursor: true });
        }
      } else setComposing(range);
    },
    [model, show],
  );
  return useMemo(
    () =>
      model && {
        model,
        visible: visibleThreads(model.threads, target?.threadId ?? null),
        composing,
        compose: setComposing,
        composeOrContinue,
        cancelCompose,
        target,
        show,
      },
    [cancelCompose, composeOrContinue, composing, model, show, target],
  );
}
