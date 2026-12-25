import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import MessageSquare from "lucide-react-native/icons/message-square";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useActionHandler } from "@/actions";
import { Button } from "@/components/ui/button";
import { FloatingSurface } from "@/components/ui/floating";
import { useEnclosingPaneFocus } from "@/panels/pane-context";

const SELECTION_SETTLE_MS = 120;
const WIDTH = 130;
const GAP = 6;

/**
 * "Start thread" at the end of a finished selection in a file. It stands in `getRoot()`, which is
 * positioned and holds `getContent()`, the text that can be asked about.
 */
export function StartThreadChip({
  getRoot,
  getContent,
  onPress,
  onShortcut,
}: {
  getRoot(): HTMLElement | null;
  getContent(): HTMLElement | null;
  onPress(range: Range): void;
  /** As `onPress`, but goes on with a thread the text already has. */
  onShortcut(range: Range): void;
}) {
  const { t } = useTranslation();
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const rangeRef = useRef<Range | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isPressed = false;
    const update = () => {
      const root = getRoot();
      const range = isPressed ? null : selectedRange(getContent());
      const last = range
        ? [...range.getClientRects()].findLast((rect) => rect.width > 0)
        : undefined;
      rangeRef.current = range;
      if (!root || !last) {
        setPlace(null);
        return;
      }
      const origin = root.getBoundingClientRect();
      const left = Math.min(last.right - origin.left, origin.width - WIDTH);
      setPlace({ left: Math.max(0, left), top: last.bottom - origin.top + GAP });
    };
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(update, SELECTION_SETTLE_MS);
    };
    const press = () => {
      isPressed = true;
    };
    const release = () => {
      isPressed = false;
      settle();
    };
    // Text that scrolls inside the root moves away from the button.
    const scroll = (event: Event) => {
      if (event.target instanceof Node && getRoot()?.contains(event.target)) {
        setPlace(null);
        settle();
      }
    };
    document.addEventListener("selectionchange", settle);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    document.addEventListener("scroll", scroll, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", settle);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [getContent, getRoot]);
  const press = useCallback(() => {
    if (rangeRef.current) onPress(rangeRef.current);
    setPlace(null);
  }, [onPress]);
  const pressKey = () => {
    const range = selectedRange(getContent());
    // One in a tab that is hidden stays selected.
    if (!range || range.getClientRects().length === 0) return { handled: false } as const;
    onShortcut(range);
    setPlace(null);
  };
  const isInteractive = useEnclosingPaneFocus()?.isInteractive ?? true;
  useActionHandler("paseo/thread.start", pressKey, { enabled: isInteractive });
  useActionHandler("paseo/thread.start-offered", pressKey, {
    enabled: isInteractive && place !== null,
  });
  const style = useMemo(() => ({ ...FRAME, ...place }), [place]);
  if (!place) return null;
  return (
    <div style={style} onMouseDown={keepSelection}>
      <FloatingSurface style={styles.chip}>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={MessageSquare}
          onPress={press}
          testID="file-thread-start"
        >
          {t("threads.start")}
        </Button>
      </FloatingSurface>
    </div>
  );
}

function selectedRange(content: HTMLElement | null): Range | null {
  const selection = window.getSelection();
  if (!content || selection?.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const { commonAncestorContainer: node } = range;
  const element = node instanceof Element ? node : node.parentElement;
  // The editor lays its threads out inside its text.
  if (!content.contains(node) || element?.closest(".cm-paseo-comment")) return null;
  return range.toString().trim() ? range.cloneRange() : null;
}

/** Pressing the button must not clear the selection it is about. */
function keepSelection(event: MouseEvent) {
  event.preventDefault();
}

/** Over an open thread, which can reach the end of the selection. */
const FRAME = { position: "absolute", zIndex: 3 } as const;

const styles = StyleSheet.create((theme) => ({
  chip: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    ...theme.shadow.md,
  },
}));
