import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";

/** Draws a permission request as the chat around the thread draws its own. */
export const PermissionCardContext = createContext<
  ((permissions: PendingPermission[]) => ReactNode) | null
>(null);

/** What a thread's fork asks the user before it goes on. */
export function ForkPermissions({ serverId, agentId }: { serverId: string; agentId: string }) {
  const render = useContext(PermissionCardContext);
  const pending = useSessionStore(
    useShallow((state) =>
      [...(state.sessions[serverId]?.pendingPermissions.values() ?? [])].filter(
        (permission) => permission.agentId === agentId,
      ),
    ),
  );
  return useMemo(() => (render && pending.length > 0 ? render(pending) : null), [pending, render]);
}
