import type { ReactNode } from "react";
import type { ChatFindProps } from "@/agent-stream/chat-find/types";

/** What the layer needs from the stream it stands on. */
export interface ThreadLayerProps extends Pick<
  ChatFindProps,
  "epoch" | "items" | "viewportRef" | "revealLoadedMessage" | "visibleMessageIds"
> {
  children: ReactNode;
}
