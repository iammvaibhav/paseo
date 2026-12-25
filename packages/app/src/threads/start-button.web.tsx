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
import { placeStartButton, type Box } from "./placement";

const ThemedThread = withUnistyles(MessageSquare);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
/** A double click selects a word before a triple click selects the paragraph. */
const SETTLE_MS = 200;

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
  onShortcut(): boolean;
  isInteractive: boolean;
}) {
  const { t } = useTranslation();
  const keys = useShortcutKeys("paseo/thread.start");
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isPressed = false;
    const settle = () => {
      clearTimeout(timer);
      if (readRects().length === 0) {
        setOffer(null);
        return;
      }
      timer = setTimeout(() => {
        if (!isPressed) setOffer(readRects().length > 0 ? ++offers : null);
      }, SETTLE_MS);
    };
    const press = (event: PointerEvent) => {
      if (event.target instanceof Node && frameRef.current?.contains(event.target)) return;
      isPressed = true;
      // A press here leaves the page, which keeps showing its selection and cannot tell.
      pages?.clearSelection();
      setOffer(null);
    };
    const release = (event: PointerEvent) => {
      if (!isPressed) return;
      isPressed = false;
      // Where the pointer rests after the drag. It is free to move over the button later.
      pointerRef.current = { x: event.clientX, y: event.clientY };
      settle();
    };
    // A page reports a selection once it is finished.
    let inPage = pages?.selected()?.selection ?? null;
    const unsubscribe = pages?.subscribe(() => {
      const selected = pages.selected();
      if ((selected?.selection ?? null) === inPage) return;
      inPage = selected?.selection ?? null;
      pointerRef.current = selected?.pointer ?? null;
      setOffer(selected ? ++offers : null);
    });
    document.addEventListener("selectionchange", settle);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      document.removeEventListener("selectionchange", settle);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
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

  const start = useCallback(() => {
    if (onStart()) setOffer(null);
  }, [onStart]);
  useActionHandler(
    "paseo/thread.start-offered",
    () => {
      if (frameRef.current?.style.visibility !== "visible" || !onShortcut()) {
        return { handled: false };
      }
      setOffer(null);
    },
    { enabled: isInteractive && offer !== null },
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
