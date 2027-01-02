import { useMemo } from "react";
import type { TextContextMenuItem } from "react-native-enriched-markdown";
import { useStableEvent } from "@/hooks/use-stable-event";

/** What the reader chose in a native view of a Markdown document. */
export interface MarkdownSelection {
  text: string;
  /**
   * Selected text: where it starts in its text view. Each table, quote and code block has a view
   * of its own, and the text after one starts a new view.
   */
  start: number;
  /** A long-pressed code block or table: how many blocks with the same text the part has before it. */
  block: number | null;
  /** The Markdown the native view shows. Streaming, `<details>` and diagrams split a document. */
  part: string;
  /** Where that part starts in the document, give or take what rendering rewrote before it. */
  partStart: number;
}

/** An entry in the menu of selected text, and of a code block or table on iOS. Native only. */
export interface MarkdownSelectionAction {
  text: string;
  /** SF Symbol name. */
  icon?: string;
  onPress(selection: MarkdownSelection): void;
}

/** The entries as the native view takes them. They change only with the actions, not the text. */
export function useSelectionMenuItems(
  actions: readonly MarkdownSelectionAction[] | undefined,
  part: string,
  partStart: number,
): TextContextMenuItem[] | undefined {
  const press = useStableEvent(
    (
      action: MarkdownSelectionAction,
      { text, selection }: Parameters<TextContextMenuItem["onPress"]>[0],
    ) =>
      action.onPress({
        text,
        start: selection.start,
        // The native view reports an empty selection for a whole block, at the block's number.
        block: selection.start === selection.end ? selection.start : null,
        part,
        partStart,
      }),
  );
  return useMemo(
    () =>
      actions?.map((action) => ({
        text: action.text,
        icon: action.icon,
        onPress: (event) => press(action, event),
      })),
    [actions, press],
  );
}
