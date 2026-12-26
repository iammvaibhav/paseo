import { useStableEvent } from "@/hooks/use-stable-event";
import { StreamItemsContext } from "./stream-items";
import type { ThreadLayerProps } from "./thread-layer-props";
import { ThreadSheet } from "./thread-sheet";

export function ThreadLayer({ children, items }: ThreadLayerProps) {
  const getItems = useStableEvent(() => items);
  return (
    <StreamItemsContext.Provider value={getItems}>
      {children}
      <ThreadSheet />
    </StreamItemsContext.Provider>
  );
}
