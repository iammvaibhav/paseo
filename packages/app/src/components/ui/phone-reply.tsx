import { useCallback, useLayoutEffect, useState, type ReactNode, type Ref } from "react";
import { View } from "react-native";
import Animated from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import {
  COMPOSER_CORNER_RADIUS,
  COMPOSER_PADDING_HORIZONTAL,
} from "@/composer/input/toolbar-rails";
import { isWeb } from "@/constants/platform";
import { COMPACT_INPUT_MAX_HEIGHT } from "@/composer/line-height";
import { useKeyboardShiftStyle } from "@/keyboard/shift";
import { TOOLBAR_DISC_SIZES } from "./control-geometry";
import {
  EditingTextInput,
  type EditingTextInputHandle,
  type EditingTextInputProps,
} from "./text-input";

// Mobile Safari can pan the visual viewport without resizing the layout viewport.
function useWebKeyboardInset() {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    if (!isWeb) return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () =>
      setInset(Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop));
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  return inset;
}

/** A sibling of the scroller. Native sheets already subtract the keyboard and home indicator. */
export function PhoneReplyDock({
  children,
  inSheet = false,
}: {
  children: ReactNode;
  inSheet?: boolean;
}) {
  const webInset = useWebKeyboardInset();
  const { style } = useKeyboardShiftStyle({ mode: "padding", enabled: !inSheet });
  return (
    <Animated.View style={[style, webInset > 0 && { marginBottom: webInset }]}>
      <View style={styles.dock}>{children}</View>
    </Animated.View>
  );
}

export function PhoneReplyField({
  ref,
  leading,
  send,
  ...props
}: EditingTextInputProps & {
  ref: Ref<EditingTextInputHandle>;
  leading?: ReactNode;
  send: ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  const { onFocus, onBlur } = props;
  const focus = useCallback<NonNullable<EditingTextInputProps["onFocus"]>>(
    (event) => {
      setFocused(true);
      onFocus?.(event);
    },
    [onFocus],
  );
  const blur = useCallback<NonNullable<EditingTextInputProps["onBlur"]>>(
    (event) => {
      setFocused(false);
      onBlur?.(event);
    },
    [onBlur],
  );
  const input = (
    <EditingTextInput
      {...props}
      ref={ref}
      multiline
      scrollEnabled
      numberOfLines={isWeb ? 1 : undefined}
      onFocus={focus}
      onBlur={blur}
      style={styles.input}
    />
  );
  return (
    <View style={[styles.frame, focused && styles.focused]} testID="phone-reply-field">
      {leading ? input : null}
      <View style={styles.row}>
        <View style={styles.leading}>{leading ?? input}</View>
        {send}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  dock: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
  },
  frame: {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: theme.borderWidth[1],
    borderRadius: COMPOSER_CORNER_RADIUS,
    paddingLeft: COMPOSER_PADDING_HORIZONTAL,
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  focused: { borderColor: theme.colors.borderFocus },
  row: { flexDirection: "row", alignItems: "flex-end", gap: theme.spacing[2] },
  leading: { flex: 1, minWidth: 0 },
  input: {
    minHeight: TOOLBAR_DISC_SIZES.touch,
    maxHeight: COMPACT_INPUT_MAX_HEIGHT,
    width: "100%",
    flexShrink: 1,
    minWidth: 0,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: 0,
    fontSize: Math.max(16, theme.fontSize.content),
    _web: { outlineStyle: "none", resize: "none", fieldSizing: "content", lineHeight: 21 },
  },
}));
