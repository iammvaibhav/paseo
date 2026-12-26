import type { ReactNode, Ref } from "react";
import type { StyleProp, View, ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { FloatingSurface } from "@/components/ui/floating";

export const THREAD_SURFACE_WIDTH = 400;

/** The floating frame of a thread box, frosted on the glass theme. */
export function ThreadSurface({
  children,
  frameStyle,
  ref,
}: {
  children: ReactNode;
  frameStyle?: StyleProp<ViewStyle>;
  ref?: Ref<View>;
}) {
  return (
    <FloatingSurface
      ref={ref}
      style={styles.surface}
      frameStyle={frameStyle}
      testID="thread-surface"
    >
      {children}
    </FloatingSurface>
  );
}

const styles = StyleSheet.create((theme) => ({
  surface: {
    // A long thread scrolls inside the frame that limits its height.
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius["2xl"],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    ...theme.shadow.lg,
  },
}));
