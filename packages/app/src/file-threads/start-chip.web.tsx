import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import MessageSquare from "lucide-react-native/icons/message-square";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useActionHandler } from "@/actions";
import { Button } from "@/components/ui/button";
import { FloatingSurface } from "@/components/ui/floating";
import { useEnclosingPaneFocus } from "@/panels/pane-context";
import { observeSelectionEnd } from "@/threads/selection-end.web";
import { QuickButtons, useThreadPromptKeys } from "@/threads/quick-buttons.web";

const SCROLL_SETTLE_MS = 120;
const WIDTH = 130;
const QUICK_WIDTH = 75;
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
  offersPrompts = false,
}: {
  getRoot(): HTMLElement | null;
  getContent(): HTMLElement | null;
  onPress(range: Range): void;
  /** As `onPress`, but goes on with a thread the text already has. */
  onShortcut(range: Range, body?: string): void;
  offersPrompts?: boolean;
}) {
  const { t } = useTranslation();
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const rangeRef = useRef<Range | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      const root = getRoot();
      const range = selectedRange(getContent());
      const last = range
        ? [...range.getClientRects()].findLast((rect) => rect.width > 0)
        : undefined;
      rangeRef.current = range;
      if (!root || !last) {
        setPlace(null);
        return;
      }
      const origin = root.getBoundingClientRect();
      const left = Math.min(
        last.right - origin.left,
        origin.width - WIDTH - (offersPrompts ? QUICK_WIDTH : 0),
      );
      setPlace({ left: Math.max(0, left), top: last.bottom - origin.top + GAP });
    };
    const stop = observeSelectionEnd({
      isOwn: (target) => frameRef.current?.contains(target) === true,
      onSelecting: () => setPlace(null),
      onSelected: update,
    });
    // Text that scrolls inside the root moves away from the button.
    const scroll = (event: Event) => {
      if (event.target instanceof Node && getRoot()?.contains(event.target)) {
        setPlace(null);
        clearTimeout(timer);
        timer = setTimeout(update, SCROLL_SETTLE_MS);
      }
    };
    document.addEventListener("scroll", scroll, true);
    return () => {
      clearTimeout(timer);
      stop();
      document.removeEventListener("scroll", scroll, true);
    };
  }, [getContent, getRoot, offersPrompts]);
  const press = useCallback(() => {
    if (rangeRef.current) onPress(rangeRef.current);
    setPlace(null);
  }, [onPress]);
  const ask = useCallback(
    (body?: string) => {
      const range = selectedRange(getContent());
      // One in a tab that is hidden stays selected.
      if (!range || range.getClientRects().length === 0) return false;
      onShortcut(range, body);
      setPlace(null);
      return true;
    },
    [getContent, onShortcut],
  );
  const pressKey = () => {
    if (!ask()) return { handled: false } as const;
  };
  const isInteractive = useEnclosingPaneFocus()?.isInteractive ?? true;
  useThreadPromptKeys(isInteractive && offersPrompts, ask);
  useActionHandler("paseo.thread.start", pressKey, { enabled: isInteractive });
  useActionHandler("paseo.thread.start-offered", pressKey, { enabled: isInteractive });
  const style = useMemo(() => ({ ...FRAME, ...place }), [place]);
  if (!place) return null;
  return (
    <div ref={frameRef} style={style} onMouseDown={keepSelection}>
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
        {offersPrompts ? <QuickButtons ask={ask} /> : null}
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
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    ...theme.shadow.md,
  },
}));
