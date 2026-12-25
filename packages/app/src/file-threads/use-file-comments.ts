import { useCallback, useMemo, useState } from "react";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { rangeOf, visibleThreads, type ThreadLines } from "./lines";
import { useFileThreads, type FileThreads } from "./use-file-threads";

/** A file's comments as its source view shows them: the threads, and the one being written. */
export interface FileComments {
  model: FileThreads;
  visible: DocThread[];
  /** The lines a new comment is being written for. */
  composing: ThreadLines | null;
  compose(range: ThreadLines): void;
  cancelCompose(): void;
  /** The thread last picked from the list, and the line to scroll to for it. */
  target: { threadId: string; line: number; revision: number } | null;
  show(thread: DocThread): void;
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
  const show = useCallback((thread: DocThread) => {
    setTarget((previous) => ({
      threadId: thread.id,
      line: rangeOf(thread).endLine,
      revision: (previous?.revision ?? 0) + 1,
    }));
  }, []);
  return useMemo(
    () =>
      model && {
        model,
        visible: visibleThreads(model.threads, target?.threadId ?? null),
        composing,
        compose: setComposing,
        cancelCompose,
        target,
        show,
      },
    [cancelCompose, composing, model, show, target],
  );
}
