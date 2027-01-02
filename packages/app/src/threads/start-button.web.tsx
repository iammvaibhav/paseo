import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Text, View } from "react-native";
import MessageSquare from "lucide-react-native/icons/message-square-text";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useActionHandler } from "@/actions";
import { CHAT_ROWS_ATTRIBUTE } from "@/chat-rail/shift.web";
import { FloatingSurface } from "@/components/ui/floating";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcutKeys } from "@/keyboard";
import { getOverlayRoot, OVERLAY_Z } from "@/lib/overlay-root";
import type { Theme } from "@/styles/theme";
import { chatEdges } from "./chat-edges.web";
import { usePagePlaces } from "./context";
import { selectedMessage } from "./message-selection.web";
import { QuickButtons, useThreadPromptKeys } from "./quick-buttons.web";
import { observeSelectionEnd } from "./selection-end.web";
import { placeStartButton, type Box } from "./placement";

const ThemedThread = withUnistyles(MessageSquare);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Offers a thread on the text the user finished selecting, also while another is open. Most
 * selections are made to copy, so it never takes the focus or the selection, and covers neither
 * the text nor the pointer.
 */
export function StartButton({
  getRoot,
  getBoxes,
  onStart,
  onShortcut,
  isInteractive,
}: {
  getRoot(): HTMLElement | null;
  /** The open threads, which the button must not stand on. */
  getBoxes(): readonly Box[];
  onStart(): boolean;
  /** As `onStart`, but goes on with a thread the text already has. */
  onShortcut(body?: string, fromKey?: boolean): boolean;
  isInteractive: boolean;
}) {
  const { t } = useTranslation();
  const keys = useShortcutKeys("paseo.thread.start");
  const frameRef = useRef<HTMLDivElement>(null);
  // Counts the offers: a selection that was extended is placed anew.
  const [offer, setOffer] = useState<number | null>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const pages = usePagePlaces();
  const readRects = useCallback((): readonly Box[] => {
    const inPage = pages?.selected();
    if (inPage) return inPage.rects;
    const rects = selectedMessage(getRoot())?.range.getClientRects();
    return rects ? [...rects].filter((rect) => rect.width > 0) : [];
  }, [getRoot, pages]);

  useEffect(() => {
    let offers = 0;
    const stop = observeSelectionEnd({
      isOwn: (target) => frameRef.current?.contains(target) === true,
      onSelecting: (by) => {
        // A press here leaves the page, which keeps showing its selection and cannot tell.
        if (by === "pointer") pages?.clearSelection();
        setOffer(null);
      },
      onSelected: (pointer) => {
        // Where the pointer rests after the drag. It is free to move over the button later.
        if (pointer) pointerRef.current = pointer;
        setOffer(readRects().length > 0 ? ++offers : null);
      },
    });
    // A page reports a selection once it is finished.
    let inPage = pages?.selected()?.selection ?? null;
    const unsubscribe = pages?.subscribe(() => {
      const selected = pages.selected();
      if ((selected?.selection ?? null) === inPage) return;
      inPage = selected?.selection ?? null;
      pointerRef.current = selected?.pointer ?? null;
      setOffer(selected ? ++offers : null);
    });
    return () => {
      stop();
      unsubscribe?.();
    };
  }, [pages, readRects]);

  // A chat scrolls by itself while its agent works: the button moves with the selected text.
  useLayoutEffect(() => {
    if (offer === null) return;
    let offset: { left: number; top: number } | null = null;
    const place = () => {
      const frame = frameRef.current;
      const scroller = getRoot()?.querySelector(`[${CHAT_ROWS_ATTRIBUTE}]`)?.parentElement;
      if (!frame || !scroller) return;
      const rects = readRects();
      const chat = chatEdges(scroller);
      const first = rects[0];
      const isInView = rects.some((rect) => rect.bottom > chat.top && rect.top < chat.bottom);
      if (!first || !isInView) {
        frame.style.visibility = "hidden";
        return;
      }
      if (!offset) {
        const size = { width: frame.offsetWidth, height: frame.offsetHeight };
        const at = placeStartButton({
          selection: rects,
          size,
          pointer: pointerRef.current,
          boxes: getBoxes(),
          chat,
        });
        if (!at) {
          frame.style.visibility = "hidden";
          return;
        }
        offset = { left: at.left - first.left, top: at.top - first.top };
      }
      const top = first.top + offset.top;
      const isOutside = top < chat.top || top + frame.offsetHeight > chat.bottom;
      frame.style.visibility = isOutside ? "hidden" : "visible";
      frame.style.left = `${first.left + offset.left}px`;
      frame.style.top = `${top}px`;
    };
    place();
    let request = 0;
    const schedule = () => {
      request ||= requestAnimationFrame(() => {
        request = 0;
        place();
      });
    };
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(request);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [getBoxes, getRoot, offer, readRects]);

  useThreadPromptKeys(isInteractive, (body) => onShortcut(body, true));
  const start = useCallback(() => {
    if (onStart()) setOffer(null);
  }, [onStart]);
  useActionHandler(
    "paseo.thread.start-offered",
    () => {
      // The button can still be on its way.
      if (!onShortcut()) return { handled: false };
      setOffer(null);
    },
    { enabled: isInteractive },
  );
  const style = useMemo(
    () =>
      ({
        position: "fixed",
        zIndex: OVERLAY_Z.floating,
        pointerEvents: "auto",
        visibility: "hidden",
      }) as const,
    [],
  );
  if (offer === null) return null;
  return createPortal(
    // The press would move the focus and clear the selection.
    <div ref={frameRef} style={style} onMouseDown={keepSelection}>
      <FloatingSurface style={styles.surface}>
        <Tooltip delayDuration={400} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              accessibilityRole="button"
              accessibilityLabel={t("threads.start")}
              focusable={false}
              onPress={start}
              style={styles.button}
              testID="thread-start"
            >
              <ThemedThread size={13} uniProps={mutedIcon} />
              <Text style={styles.label}>{t("threads.start")}</Text>
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="bottom" align="center" offset={8}>
            <View style={styles.tooltip}>
              <Text style={styles.tooltipText}>{t("threads.startHint")}</Text>
              {keys ? <Shortcut chord={keys} /> : null}
            </View>
          </TooltipContent>
        </Tooltip>
        <QuickButtons ask={onShortcut} />
      </FloatingSurface>
    </div>,
    getOverlayRoot(),
  );
}

function keepSelection(event: { preventDefault(): void }) {
  event.preventDefault();
}

const styles = StyleSheet.create((theme) => ({
  surface: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    ...theme.shadow.md,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    height: 26,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  tooltip: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  tooltipText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));
