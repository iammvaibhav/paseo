import { useCallback, useEffect } from "react";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useStableEvent } from "@/hooks/use-stable-event";
import { hasFocusManagingOverlay } from "@/keyboard";
import { resolveKeyboardFocusScope } from "@/keyboard/focus-scope";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import {
  THREAD_KEYS,
  THREAD_LABELS,
  threadKey,
  threadPrompt,
  type ThreadKey,
} from "./quick-prompts";

/** Bubble after app shortcuts and extensions. Only a live selection can claim the key. */
export function useThreadPromptKeys(enabled: boolean, ask: (body: string) => boolean) {
  const down = useStableEvent((event: KeyboardEvent) => {
    if (event.key.length !== 1 || event.keyCode === 229 || window.getSelection()?.isCollapsed)
      return;
    const { capturingShortcut, commandCenterOpen } = useKeyboardShortcutsStore.getState();
    const key = threadKey(
      event,
      resolveKeyboardFocusScope({ target: event.target, commandCenterOpen }),
    );
    if (!key || capturingShortcut || hasFocusManagingOverlay()) return;
    if (
      document.activeElement?.closest(
        '.cm-editor,.monaco-editor,[role="textbox"],[role="searchbox"]',
      )
    )
      return;
    if (ask(threadPrompt(key))) event.preventDefault();
  });
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [down, enabled]);
}

export function QuickButtons({ ask }: { ask(body: string): void }) {
  return THREAD_KEYS.map((letter) => <QuickButton key={letter} letter={letter} ask={ask} />);
}

function QuickButton({ letter, ask }: { letter: ThreadKey; ask(body: string): void }) {
  const label = `${THREAD_LABELS[letter]} · Send now (${letter.toUpperCase()})`;
  const press = useCallback(() => ask(threadPrompt(letter)), [ask, letter]);
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={label}
          focusable={false}
          style={styles.button}
          onPress={press}
        >
          <Text style={styles.key}>{letter.toUpperCase()}</Text>
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.label}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    width: 25,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  key: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));
