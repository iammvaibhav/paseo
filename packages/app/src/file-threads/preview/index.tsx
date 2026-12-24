import { useEffect, useMemo } from "react";
import type { TextContextMenuItem } from "react-native-enriched-markdown";
import { useTranslation } from "react-i18next";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FileCommentSheet } from "../comment-sheet";
import { rangeOf } from "../lines";
import type { PreviewCommentsProps } from "./types";
import { findSelection, sourceWords } from "./words";

/**
 * Comments on a rendered Markdown document. The native text view cannot be drawn on, so a thread
 * opens from the toolbar's list, and a new one from the text selection menu.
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
  const selectionActions = useMemo<TextContextMenuItem[] | undefined>(
    () =>
      compose && [
        {
          text: t("review.comment.save"),
          icon: "text.bubble",
          onPress: ({ text, selection }) => {
            const lines = findSelection(
              sourceWords(source),
              text,
              selection.start / Math.max(1, source.length),
            );
            if (lines) compose(lines);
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
