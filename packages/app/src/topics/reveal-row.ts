import type { ScrollView, View } from "react-native";
import { getScrollOffsetToRevealItem } from "@/components/ui/scroll-reveal";

/** Scrolls `row` into `list` when any of it is out of sight. `offset` is where the list is now. */
export function revealRow(
  list: ScrollView | null,
  row: View | null,
  offset: number,
  animated: boolean,
): void {
  const viewport = list?.getNativeScrollRef()?.getBoundingClientRect();
  const bounds = row?.getBoundingClientRect();
  if (!list || !viewport?.height || !bounds?.height) return;
  const target = getScrollOffsetToRevealItem({
    currentOffset: offset,
    viewportHeight: viewport.height,
    itemTop: offset + bounds.top - viewport.top,
    itemHeight: bounds.height,
  });
  if (target !== offset) list.scrollTo({ y: target, animated });
}
