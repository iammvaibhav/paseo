import { useContext, useEffect, useRef, useState } from "react";
import { ChatFindState } from "@/agent-stream/chat-find/context";
import type { View } from "react-native";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { isWeb } from "@/constants/platform";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useEnclosingPaneFocus } from "@/panels/pane-context";

/** An open box can be scrolled away, or be in a tab behind another one. */
const SHOWN_SHARE = 0.5;

/**
 * Marks an open thread as read once the user has it in front of him: the app has the focus and at
 * least half of the box is on screen. Returns the ref for the box.
 */
export function useMarkRead(
  { id, unread }: Pick<DocThread, "id" | "unread">,
  markRead: (threadId: string) => void,
) {
  const ref = useRef<View>(null);
  const isAppActive = useAppActivelyVisible();
  const isWorkspaceShown = useEnclosingPaneFocus()?.isWorkspaceFocused ?? true;
  const [isOnScreen, setIsOnScreen] = useState(!isWeb);
  useEffect(() => {
    const element = ref.current;
    if (!isWeb || !(element instanceof HTMLElement)) return;
    const observer = new IntersectionObserver(
      (entries) => setIsOnScreen((entries.at(-1)?.intersectionRatio ?? 0) >= SHOWN_SHARE),
      { threshold: SHOWN_SHARE },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const finding = useContext(ChatFindState) !== "closed";
  const isShown = !finding && isAppActive && isWorkspaceShown && isOnScreen;
  useEffect(() => {
    if (unread && isShown) markRead(id);
  }, [id, isShown, markRead, unread]);
  return ref;
}
