import { useEffect, useMemo, type RefObject } from "react";
import { createPortal } from "react-dom";
import { EditorView } from "@codemirror/view";
import { rangeOf } from "../lines";
import { ThreadView } from "@/threads/thread-view";
import { NewFileThread } from "../new-thread";
import type { FileComments } from "../use-file-comments";
import type { EditorBlock, EditorCommentsModel } from "./model.web";

export { EditorCommentsModel } from "./model.web";

const NEW_COMMENT = "new";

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

  const target = comments?.target ?? null;
  useEffect(() => {
    const view = editor.current;
    if (!view || !target) return;
    const line = view.state.doc.line(Math.min(target.line, view.state.doc.lines));
    view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
  }, [editor, target]);

  if (!comments) return null;
  return (
    <>
      {comments.visible.map((thread) =>
        createPortal(
          <ThreadView thread={thread} actions={comments.model} />,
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
