import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  MarkdownSelection,
  MarkdownSelectionAction,
} from "@/components/markdown/selection-actions";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getStreamItemMessageId, type AssistantMessageItem } from "@/types/stream";
import { useOpenThreadActions } from "./context";
import { quoteInMessage } from "./message-quote";
import { subjectCursor } from "./use-agent-threads";

export interface MessageSelectionMenuProps {
  item: AssistantMessageItem;
  /** Renders the message, with the entries to add to its native selection menu. */
  children(selectionActions: MarkdownSelectionAction[] | undefined): ReactNode;
}

/** Starts a thread from the selection menu of a native message. */
export function MessageSelectionMenu({ item, children }: MessageSelectionMenuProps) {
  const { t } = useTranslation();
  const { startThread } = useOpenThreadActions();
  // The message grows while the agent writes it. Entries that changed with it would render every
  // finished part again.
  const start = useStableEvent((selection: MarkdownSelection) => {
    const anchor = quoteInMessage(item.text, selection);
    if (!anchor) return;
    const itemId = getStreamItemMessageId(item);
    startThread?.({
      subject: { kind: "message", itemId, ...subjectCursor(item.timelineCursor) },
      anchor,
    });
  });
  const offersThreads = startThread !== null;
  const selectionActions = useMemo<MarkdownSelectionAction[] | undefined>(
    () =>
      offersThreads
        ? [{ text: t("threads.start"), icon: "text.bubble", onPress: start }]
        : undefined,
    [offersThreads, start, t],
  );
  return children(selectionActions);
}
