import { createContext, useContext } from "react";

// One settings observer at the root, not a query observer per message and indicator.
export const ResourceSaverContext = createContext(false);

export function useResourceSaver(): boolean {
  return useContext(ResourceSaverContext);
}
