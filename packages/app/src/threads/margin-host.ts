import { createContext, useContext } from "react";

/** Takes the element in the chat's scroll content that the open threads stand in. Web only. */
export const MarginHostContext = createContext<((host: HTMLElement | null) => void) | null>(null);

export function useMarginHost() {
  return useContext(MarginHostContext);
}
