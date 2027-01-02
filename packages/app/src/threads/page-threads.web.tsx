import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { withUnistyles } from "react-native-unistyles";
import type { PageRect } from "@getpaseo/protocol/page/kit";
import type { PageFrameThreads } from "@/components/page-frame/types";
import { useMessageThreads, useOpenThreadActions, usePagePlaces } from "./context";
import { pagePassages, pageThreadColors } from "./page-places";
import { threadPrompt } from "./quick-prompts";
import { StreamItemsContext } from "./stream-items";
import { cursorOfItem } from "./use-agent-threads";
import type { PageThreadsProps } from "./page-threads";
import { MARK_SIZE, ThreadMark, useMarkLayer } from "./thread-marks.web";
import { spreadMarks } from "./placement";

const NO_PLACES: Record<string, PageRect> = {};

function PageThreadsImpl({
  itemId,
  title,
  children,
  thread = "",
  open = "",
}: PageThreadsProps & { thread?: string; open?: string }) {
  const pages = usePagePlaces();
  const marks = useMessageThreads(itemId);
  const { openThreadsAt, startOrContinue } = useOpenThreadActions();
  const getItems = useContext(StreamItemsContext);
  const frameRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const layerStyle = useMarkLayer(layerRef);
  const [places, setPlaces] = useState(NO_PLACES);
  const passages = useMemo(() => pagePassages(marks), [marks]);
  useEffect(
    () =>
      pages?.open({
        itemId,
        title,
        frameRect: () => {
          const frame = frameRef.current?.querySelector("iframe");
          return frame && frame.getClientRects().length > 0 ? frame.getBoundingClientRect() : null;
        },
      }),
    [itemId, pages, title],
  );
  const handleSelection = useCallback<PageFrameThreads["onSelection"]>(
    (selection, key) => {
      pages?.setSelection(itemId, selection);
      if (!key || !selection) return;
      pages?.clearSelection();
      const { quote, before, after } = selection;
      startOrContinue?.(
        {
          subject: { kind: "page", itemId, title, ...cursorOfItem(getItems(), itemId) },
          anchor: { quote, before, after },
        },
        threadPrompt(key),
      );
    },
    [getItems, itemId, pages, startOrContinue, title],
  );
  const handlePlaces = useCallback<PageFrameThreads["onPlaces"]>(
    (next) => {
      setPlaces(next);
      pages?.setPlaces(itemId, next, passages);
    },
    [itemId, pages, passages],
  );
  const handleEscape = useCallback(() => pages?.escape(), [pages]);
  const threads = useMemo(
    (): PageFrameThreads => ({
      passages,
      colors: { thread, open },
      onSelection: handleSelection,
      onPlaces: handlePlaces,
      onPress: openThreadsAt,
      onEscape: handleEscape,
    }),
    [handleEscape, handlePlaces, handleSelection, open, openThreadsAt, passages, thread],
  );
  const tops = useMemo(() => {
    const marked = marks.flatMap(({ hasMark, id }) => (hasMark ? [id] : []));
    // A passage the page no longer has keeps its mark, at the top of the page.
    return spreadMarks(
      new Map(
        marked.map((id) => {
          const place = places[id];
          return [id, place ? (place.top + Math.min(place.bottom, place.top + 24)) / 2 : 0];
        }),
      ),
      MARK_SIZE,
    );
  }, [marks, places]);
  return (
    <div ref={frameRef} style={FRAME}>
      {/* The frame stays mounted when the host starts to offer threads. */}
      {children(pages ? threads : undefined)}
      <div ref={layerRef} style={layerStyle}>
        {marks.map(({ hasMark, id, isNew }) =>
          hasMark ? (
            <ThreadMark key={id} threadId={id} isNew={isNew} top={tops.get(id) ?? 0} />
          ) : null,
        )}
      </div>
    </div>
  );
}

const FRAME = { position: "relative" } as const;

const Themed = withUnistyles(PageThreadsImpl);

/** The threads on a page: their passages lit in the page, and their marks beside it. */
export function PageThreads(props: PageThreadsProps) {
  return <Themed {...props} uniProps={pageThreadColors} />;
}
