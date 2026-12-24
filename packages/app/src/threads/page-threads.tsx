import type { ReactNode } from "react";
import type { PageFrameThreads } from "@/components/page-frame/types";

export interface PageThreadsProps {
  /** The `show_page` call in the chat. */
  itemId: string;
  title: string;
  children(threads: PageFrameThreads | undefined): ReactNode;
}

/** A page in a native WebView offers no threads: they are in the list and in the chat's rows. */
export function PageThreads({ children }: PageThreadsProps) {
  return children(undefined);
}
