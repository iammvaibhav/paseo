import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { EditorView } from "@codemirror/view";
import { rangeOf } from "../lines";
import { FoldedThread } from "../folded-thread";
import { focusReply } from "../focus-reply.web";
import { StartThreadChip } from "../start-chip.web";
import { ThreadView } from "../thread-view";
import { NewFileThread } from "../new-thread";
import type { FileComments } from "../use-file-comments";
import { selectedLines, type EditorBlock, type EditorCommentsModel } from "./model.web";

export { EditorCommentsModel } from "./model.web";

const NEW_COMMENT = "new";
const NONE: ReadonlySet<string> = new Set();

/** Shows a file's comments under their lines in the editor, through the nodes of `model`. */
export function EditorComments({
  model,
  editor,
  comments,
}: {
  model: EditorCommentsModel;
  editor: RefObject<EditorView | null>;
  comments: FileComments | null;
}) {
  const enabled = comments !== null;
  useEffect(() => {
    if (editor.current) model.setEnabled(editor.current, enabled);
  }, [editor, enabled, model]);
  const compose = comments?.compose;
  useEffect(() => {
    model.onAdd = compose ?? null;
  }, [compose, model]);

  const visible = comments?.visible;
  const composing = comments?.composing ?? null;
  const blocks = useMemo<EditorBlock[]>(() => {
    const threads = (visible ?? []).map((thread) => ({
      key: thread.id,
      line: rangeOf(thread).endLine,
    }));
    return composing ? [...threads, { key: NEW_COMMENT, line: composing.endLine }] : threads;
  }, [composing, visible]);
  useEffect(() => {
    if (enabled && editor.current) model.show(editor.current, blocks);
  }, [blocks, editor, enabled, model]);
  useEffect(() => {
    // The box was not in the document yet when its field asked for the cursor.
    if (composing) focusReply(model.nodeFor(NEW_COMMENT));
  }, [composing, model]);

  const target = comments?.target ?? null;
  useEffect(() => {
    const view = editor.current;
    if (!view || !target) return;
    const line = view.state.doc.line(Math.min(target.line, view.state.doc.lines));
    view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
  }, [editor, target]);

  const [folded, setFolded] = useState<ReadonlySet<string>>(NONE);
  const fold = useCallback(
    (threadId: string) => {
      if (model.nodeFor(threadId).contains(document.activeElement)) editor.current?.focus();
      setFolded((current) => new Set(current).add(threadId));
    },
    [editor, model],
  );
  const unfold = useCallback((threadId: string) => {
    setFolded((current) => new Set([...current].filter((id) => id !== threadId)));
  }, []);
  // Picked from the list, a thread is there to be read.
  useEffect(() => {
    if (target) unfold(target.threadId);
  }, [target, unfold]);
  const getRoot = useCallback(() => editor.current?.dom ?? null, [editor]);
  const getContent = useCallback(() => editor.current?.contentDOM ?? null, [editor]);
  const start = useCallback(() => {
    if (editor.current) compose?.(selectedLines(editor.current.state));
  }, [compose, editor]);
  const composeOrContinue = comments?.composeOrContinue;
  const startByKey = useCallback(() => {
    if (editor.current) composeOrContinue?.(selectedLines(editor.current.state));
  }, [composeOrContinue, editor]);
  useEffect(() => {
    if (!target?.takesCursor) return;
    // After the thread is unfolded.
    const request = requestAnimationFrame(() => focusReply(model.nodeFor(target.threadId)));
    return () => cancelAnimationFrame(request);
  }, [model, target]);

  if (!comments) return null;
  const frame = getRoot();
  return (
    <>
      {frame
        ? createPortal(
            <StartThreadChip
              getRoot={getRoot}
              getContent={getContent}
              onPress={start}
              onShortcut={startByKey}
            />,
            frame,
          )
        : null}
      {comments.visible.map((thread) =>
        createPortal(
          folded.has(thread.id) ? (
            <FoldedThread thread={thread} onOpen={unfold} />
          ) : (
            <ThreadView thread={thread} actions={comments.model} onMinimise={fold} />
          ),
          model.nodeFor(thread.id),
          thread.id,
        ),
      )}
      {composing
        ? createPortal(
            <NewFileThread
              key={`${composing.startLine}-${composing.endLine}`}
              range={composing}
              model={comments.model}
              onClose={comments.cancelCompose}
            />,
            model.nodeFor(NEW_COMMENT),
            NEW_COMMENT,
          )
        : null}
    </>
  );
}
