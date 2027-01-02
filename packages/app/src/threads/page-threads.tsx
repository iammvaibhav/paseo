import { useContext, useMemo, type ReactNode } from "react";
import { withUnistyles } from "react-native-unistyles";
import type { PageFrameThreads } from "@/components/page-frame/types";
import { useMessageThreads, useOpenThreadActions } from "./context";
import { pagePassages, pageThreadColors } from "./page-places";
import { StreamItemsContext } from "./stream-items";
import { cursorOfItem } from "./use-agent-threads";

export interface PageThreadsProps {
  /** The `show_page` call in the chat. */
  itemId: string;
  title: string;
  children(threads: PageFrameThreads | undefined): ReactNode;
}

function PageThreadsImpl({
  itemId,
  title,
  children,
  thread = "",
  open = "",
}: PageThreadsProps & { thread?: string; open?: string }) {
  const { openThreadsAt, startThread } = useOpenThreadActions();
  const getItems = useContext(StreamItemsContext);
  const marks = useMessageThreads(itemId);
  const threads = useMemo(
    (): PageFrameThreads | undefined =>
      startThread
        ? {
            passages: pagePassages(marks),
            colors: { thread, open },
            onSelection: (selection) => {
              if (!selection) return;
              const { quote, before, after } = selection;
              const cursor = cursorOfItem(getItems(), itemId);
              startThread({
                subject: { kind: "page", itemId, title, ...cursor },
                anchor: { quote, before, after },
              });
            },
            // Marks beside the page need a margin that a phone does not have.
            onPlaces: () => {},
            onPress: openThreadsAt,
            // A phone has no Escape, and its sheet closes itself.
            onEscape: () => {},
          }
        : undefined,
    [getItems, itemId, marks, open, openThreadsAt, startThread, thread, title],
  );
  return children(threads);
}

const Themed = withUnistyles(PageThreadsImpl);

/** The threads on a page in a native WebView: their passages lit, and the menu entry to start one. */
export function PageThreads(props: PageThreadsProps) {
  return <Themed {...props} uniProps={pageThreadColors} />;
}
