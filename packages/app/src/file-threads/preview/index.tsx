import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { MarkdownSelectionAction } from "@/components/markdown/selection-actions";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { quoteInMessage } from "@/threads/message-quote";
import { FileCommentSheet } from "../comment-sheet";
import { rangeOf, selectedText } from "../lines";
import type { PreviewCommentsProps } from "./types";
import { linesOfSelection } from "./native-selection";

/**
 * Comments on a rendered Markdown document. The native text view cannot be drawn on, so a thread
 * opens from the toolbar's list, and a new one from the selection menu.
 */
export function PreviewComments({ comments, source, children }: PreviewCommentsProps) {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const compose = comments?.compose;
  const target = comments?.target;
  const thread = comments?.visible.find((item) => item.id === target?.threadId);
  useEffect(() => {
    if (active && target && thread) compose?.(rangeOf(thread));
    // Once per pick from the list, not when the thread gets a message.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);
  const selectionActions = useMemo<MarkdownSelectionAction[] | undefined>(
    () =>
      compose && [
        {
          text: t("threads.start"),
          icon: "text.bubble",
          onPress: (selection) => {
            const lines = linesOfSelection(source, selection);
            const selected = quoteInMessage(source, selection);
            if (lines)
              compose({ ...lines, ...(selected ? { selected: selectedText(selected) } : {}) });
          },
        },
      ],
    [compose, source, t],
  );
  return (
    <>
      {children(selectionActions)}
      {comments ? <FileCommentSheet comments={comments} /> : null}
    </>
  );
}
