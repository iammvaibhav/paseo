import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { useDisclosureHold } from "./disclosure";

export interface FoldedRows {
  isOpen(rowId: string): boolean;
  setOpen(rowId: string, open: boolean): void;
}

const FoldedRowsContext = createContext<FoldedRows>({
  isOpen: () => false,
  setOpen: () => {},
});

export const FoldedRowsProvider = FoldedRowsContext.Provider;

/**
 * Which of the rows that fold a message to one line (voice calls, messages from a client) the
 * reader opened. Held by the chat, since a row far away unmounts.
 */
export function useFoldedRows(): FoldedRows {
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const setOpen = useCallback((rowId: string, open: boolean) => {
    setOpenIds((previous) => {
      if (previous.has(rowId) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
  }, []);
  return useMemo(() => ({ isOpen: (rowId) => openIds.has(rowId), setOpen }), [openIds, setOpen]);
}

export function useFoldedRow(rowId: string) {
  const { isOpen, setOpen } = useContext(FoldedRowsContext);
  const hold = useDisclosureHold();
  const isExpanded = isOpen(rowId);
  const toggle = useCallback(
    () => hold(() => setOpen(rowId, !isExpanded)),
    [hold, isExpanded, rowId, setOpen],
  );
  return { isExpanded, toggle };
}
