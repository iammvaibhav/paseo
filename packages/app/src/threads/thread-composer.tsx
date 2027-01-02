import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { View, type NativeSyntheticEvent, type TextInputKeyPressEventData } from "react-native";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useActionHandler } from "@/actions";
import { TOOLBAR_DISC_SIZE, TOOLBAR_DISC_SIZES } from "@/components/ui/control-geometry";
import { bySizing } from "@/components/ui/control-sizing";
import { PhoneReplyField } from "@/components/ui/phone-reply";
import { PressHighlight } from "@/components/ui/press-highlight";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import type { Theme } from "@/styles/theme";

const ThemedArrowUp = withUnistyles(ArrowUp);
const actionIcon = (theme: Theme) => ({ color: theme.colors.primaryActionForeground });
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

type ThreadKeyPress = NativeSyntheticEvent<
  TextInputKeyPressEventData & { shiftKey?: boolean; isComposing?: boolean }
>;

/** The message field of a thread: Enter sends, Mod+Shift+Enter to a fork, Shift+Enter breaks the line. */
export function ThreadComposer({
  docked = false,
  placeholder,
  autoFocus,
  initialText = "",
  leading,
  forkRefusal,
  onChangeText,
  onSend,
  onEscape,
}: {
  docked?: boolean;
  placeholder: string;
  autoFocus: boolean;
  initialText?: string;
  /** What sits left of the send button: the answerer toggle, or the fork's summary action. */
  leading?: ReactNode;
  /** Why a message from here cannot go to a fork. Null when it can, or goes to one anyway. */
  forkRefusal: string | null;
  onChangeText?: (text: string) => void;
  /** Resolves false when the host refused the message; the text then stays in the field. */
  onSend(text: string, options: { toFork: boolean }): Promise<boolean>;
  onEscape?(): void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<EditingTextInputHandle>(null);
  const [hasText, setHasText] = useState(initialText.trim().length > 0);
  const change = useCallback(
    (text: string) => {
      setHasText(text.trim().length > 0);
      onChangeText?.(text);
    },
    [onChangeText],
  );
  const toast = useToast();
  const send = useCallback(
    async (options = { toFork: false }) => {
      const text = inputRef.current?.getText() ?? "";
      if (!text.trim()) return;
      if (options.toFork && forkRefusal !== null) {
        toast.show(forkRefusal);
        return;
      }
      // The field empties at once; a refused message comes back.
      inputRef.current?.reset();
      change("");
      if (await onSend(text.trim(), options)) return;
      inputRef.current?.replaceText(text);
      change(text);
    },
    [change, forkRefusal, onSend, toast],
  );
  // Several threads can be open, and the chat's own field is beside them.
  useActionHandler("paseo.thread.message-to-fork", () => void send({ toFork: true }), {
    enabled: () => inputRef.current?.isFocused() ?? false,
  });
  const handleKeyPress = useCallback(
    (event: ThreadKeyPress) => {
      const { key, shiftKey, isComposing } = event.nativeEvent;
      if (!isWeb || isComposing) return;
      if (key === "Escape" && onEscape) {
        event.preventDefault();
        onEscape();
      }
      if (key !== "Enter" || shiftKey) return;
      event.preventDefault();
      void send();
    },
    [onEscape, send],
  );
  const press = useCallback(() => void send(), [send]);
  const sendButton = useMemo(
    () => (
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={t("threads.send")}
        disabled={!hasText}
        onPress={press}
        style={[styles.send, hasText && styles.sendReady]}
        testID="thread-send"
      >
        <ThemedArrowUp size={16} uniProps={hasText ? actionIcon : mutedIcon} />
      </PressHighlight>
    ),
    [hasText, press, t],
  );
  if (docked) {
    return (
      <PhoneReplyField
        ref={inputRef}
        placeholder={placeholder}
        accessibilityLabel={placeholder}
        initialValue={initialText}
        autoFocus={autoFocus}
        leading={leading}
        send={sendButton}
        onChangeText={change}
        onKeyPress={handleKeyPress}
        testID="thread-input"
      />
    );
  }
  const field = (
    <EditingTextInput
      ref={inputRef}
      initialValue={initialText}
      placeholder={placeholder}
      placeholderTone="extraMuted"
      autoFocus={autoFocus}
      multiline
      onChangeText={change}
      onKeyPress={handleKeyPress}
      style={styles.input}
      testID="thread-input"
    />
  );
  if (!leading) {
    return (
      <View style={styles.row}>
        {field}
        {sendButton}
      </View>
    );
  }
  return (
    <View style={styles.stack}>
      {field}
      <View style={styles.toolbar}>
        <View style={styles.leading}>{leading}</View>
        {sendButton}
      </View>
    </View>
  );
}

const LINE_HEIGHT = 20;
/** Centers one line beside the send button. */
const INPUT_PADDING = bySizing({
  touch: (TOOLBAR_DISC_SIZES.touch - LINE_HEIGHT) / 2,
  pointer: (TOOLBAR_DISC_SIZES.pointer - LINE_HEIGHT) / 2,
});

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", alignItems: "flex-end", gap: theme.spacing[2] },
  stack: { gap: theme.spacing[2] },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  leading: { flexShrink: 1, minWidth: 0 },
  input: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    paddingHorizontal: 0,
    paddingVertical: INPUT_PADDING,
    maxHeight: 160,
    ...(isWeb
      ? ({
          lineHeight: LINE_HEIGHT,
          outlineStyle: "none",
          resize: "none",
          fieldSizing: "content",
        } as object)
      : {}),
  },
  send: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  sendReady: { backgroundColor: theme.colors.primaryAction },
}));
