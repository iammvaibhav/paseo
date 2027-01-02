import { useCallback, useMemo, useRef, useState } from "react";
import { View, type NativeSyntheticEvent, type TextInputKeyPressEventData } from "react-native";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { bySizing, TOOLBAR_DISC_SIZE, TOOLBAR_DISC_SIZES } from "@/components/ui/control-geometry";
import { FormTextInput } from "@/components/ui/form-field";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PhoneReplyField } from "@/components/ui/phone-reply";
import { useIsCompactFormFactor } from "@/constants/layout";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { isWeb, isNative } from "@/constants/platform";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { Topic } from "./types";
import { useTopicDrafts } from "./view-state";

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedSpinner = withUnistyles(LoadingSpinner);
const readyIcon = (theme: Theme) => ({ color: theme.colors.primaryActionForeground });

const MAX_MESSAGE_LENGTH = 12_000;

type ReplyKeyPress = NativeSyntheticEvent<
  TextInputKeyPressEventData & { shiftKey?: boolean; isComposing?: boolean }
>;

function placeholderFor(topic: Topic): string {
  const { name } = topic.owner;
  if (topic.proposal) return `Ask ${name} about this decision…`;
  return `Write to ${name}…`;
}

/**
 * Free text on a topic, never an approval. Enter sends, Shift+Enter breaks the line. Mount it with
 * the topic's id as its `key`: what is typed belongs to one topic.
 */
export function ReplyField({
  topic,
  sending,
  disabled,
  onSend,
  onEditing,
}: {
  onEditing(focused: boolean): void;
  topic: Topic;
  sending: boolean;
  /** Another answer is on its way. Typing stays possible, sending does not. */
  disabled: boolean;
  /** Resolves false when the host refused the message; the text then comes back. */
  onSend(text: string): Promise<boolean>;
}) {
  const inputRef = useRef<EditingTextInputHandle>(null);
  const setDraft = useTopicDrafts((state) => state.setDraft);
  const [initialText] = useState(() => useTopicDrafts.getState().drafts[topic.id] ?? "");
  const [hasText, setHasText] = useState(initialText.trim().length > 0);
  const [focused, setFocused] = useState(false);
  const canSend = hasText && !disabled;

  const change = useCallback(
    (text: string) => {
      setHasText(text.trim().length > 0);
      setDraft(topic.id, text);
    },
    [setDraft, topic.id],
  );
  const send = useCallback(async () => {
    const text = inputRef.current?.getText() ?? "";
    if (!text.trim() || disabled) return;
    // The field empties at once; a refused message comes back unless another was begun.
    inputRef.current?.reset();
    change("");
    if (await onSend(text)) return;
    if (inputRef.current?.getText()) return;
    inputRef.current?.replaceText(text);
    change(text);
  }, [change, disabled, onSend]);
  const press = useCallback(() => void send(), [send]);
  const handleKeyPress = useCallback(
    (event: ReplyKeyPress) => {
      const { key, shiftKey, isComposing } = event.nativeEvent;
      if (!isWeb || isComposing) return;
      if (key === "Escape") inputRef.current?.blur();
      if (key !== "Enter" || shiftKey) return;
      event.preventDefault();
      void send();
    },
    [send],
  );
  const handleFocus = useCallback(() => {
    setFocused(true);
    onEditing(true);
  }, [onEditing]);
  const handleBlur = useCallback(() => {
    setFocused(false);
    onEditing(false);
  }, [onEditing]);

  const sendButton = useMemo(
    () => (
      <View style={styles.sendSlot}>
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel="Send"
          disabled={!canSend}
          onPress={press}
          style={[styles.send, canSend && styles.sendReady]}
          testID="topic-reply-send"
        >
          {sending ? (
            <ThemedSpinner size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
          ) : (
            <ThemedArrowUp
              size={ICON_SIZE.md}
              uniProps={canSend ? readyIcon : mutedIconColorMapping}
            />
          )}
        </PressHighlight>
      </View>
    ),
    [canSend, press, sending],
  );
  const frameStyle = useMemo(() => [styles.frame, !focused && styles.frameRest], [focused]);
  const placeholder = placeholderFor(topic);
  const compact = useIsCompactFormFactor();
  if (compact || isNative) {
    return (
      <PhoneReplyField
        onFocus={handleFocus}
        onBlur={handleBlur}
        ref={inputRef}
        initialValue={initialText}
        onChangeText={change}
        onKeyPress={handleKeyPress}
        maxLength={MAX_MESSAGE_LENGTH}
        placeholder={placeholder}
        accessibilityLabel={placeholder}
        send={sendButton}
        testID="topic-reply-input"
      />
    );
  }

  return (
    <FormTextInput
      ref={inputRef}
      initialValue={initialText}
      onChangeText={change}
      onKeyPress={handleKeyPress}
      onFocus={handleFocus}
      onBlur={handleBlur}
      multiline
      numberOfLines={1}
      maxLength={MAX_MESSAGE_LENGTH}
      placeholder={placeholder}
      accessibilityLabel={placeholder}
      trailing={sendButton}
      frameStyle={frameStyle}
      inputStyle={styles.input}
      testID="topic-reply-input"
    />
  );
}

const LINE_RATIO = 1.4;
const INPUT_MAX_HEIGHT = 200;

const styles = StyleSheet.create((theme) => {
  const lineHeight = Math.round(theme.fontSize.content * LINE_RATIO);
  return {
    frame: {
      minHeight: 0,
      paddingVertical: theme.spacing[2],
      paddingLeft: theme.spacing[4],
      paddingRight: theme.spacing[2],
      borderRadius: theme.borderRadius.xl,
      backgroundColor: "transparent",
    },
    // The focus colours are the field's own; at rest it is drawn like the card above it.
    frameRest: {
      borderColor: theme.colors.borderAccent,
    },
    input: {
      fontSize: theme.fontSize.content,
      lineHeight,
      // Centres one line beside the send button.
      paddingVertical: bySizing({
        touch: (TOOLBAR_DISC_SIZES.touch - lineHeight) / 2,
        pointer: (TOOLBAR_DISC_SIZES.pointer - lineHeight) / 2,
      }),
      maxHeight: INPUT_MAX_HEIGHT,
      ...(isWeb ? ({ resize: "none", fieldSizing: "content" } as object) : {}),
    },
    sendSlot: {
      alignSelf: "flex-end",
    },
    send: {
      width: TOOLBAR_DISC_SIZE,
      height: TOOLBAR_DISC_SIZE,
      borderRadius: theme.borderRadius.full,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: theme.colors.surface2,
    },
    sendReady: {
      backgroundColor: theme.colors.primaryAction,
    },
  };
});
