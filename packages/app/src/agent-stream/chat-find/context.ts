import { createContext } from "react";

/** Keep open thread boxes mounted, with their drafts and scroll positions, behind a find preview. */
export const ChatFindState = createContext<"closed" | "open" | "thread">("closed");
