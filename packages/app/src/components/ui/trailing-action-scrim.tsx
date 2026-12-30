import { useId } from "react";
import { View, type TextStyle, type ViewStyle } from "react-native";
import Svg, { Defs, LinearGradient as SvgLinearGradient, Rect, Stop } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { type LayoutValue, mapLayout } from "@/components/ui/control-geometry";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { useResourceSaver } from "@/hooks/use-resource-saver";

export const SCRIM_WIDTH = 48;
// The fade is a fixed length so a wider scrim only adds solid surface under its actions.
const SCRIM_FADE_WIDTH = SCRIM_WIDTH * 0.55;

/**
 * The scrim's fade as a mask on the content itself, for a translucent fill the scrim cannot
 * repaint without showing as a solid strip. `inset` is how far the content's right edge sits left
 * of the scrim's. Web only: React Native Web passes CSS masks through, native has none.
 */
export function trailingActionFadeMask(width: number, inset = 0): (ViewStyle & TextStyle) | null {
  const end = width - inset;
  if (end <= 0) return null;
  const solid = Math.max(0, end - SCRIM_FADE_WIDTH);
  const mask = `linear-gradient(to left, transparent ${solid}px, black ${end}px)`;
  // Fits both a View and a Text.
  return { maskImage: mask, WebkitMaskImage: mask } as unknown as ViewStyle & TextStyle;
}

function TrailingActionScrimSvg({ gradientId, color }: { gradientId: string; color: string }) {
  const resourceSaver = useResourceSaver();
  if (resourceSaver) {
    return <View style={styles.solid(color)} />;
  }
  return (
    <Svg width="100%" height="100%" preserveAspectRatio="none">
      <Defs>
        {/* Measured in pixels from the scrim's start, so the fade keeps its length at any width
            and the surface stays solid past it. */}
        <SvgLinearGradient
          id={gradientId}
          gradientUnits="userSpaceOnUse"
          x1={0}
          y1={0}
          x2={SCRIM_FADE_WIDTH}
          y2={0}
        >
          {/* Vary opacity rather than interpolating toward `transparent`, which crosses black in
              some engines and leaves a grey fringe. */}
          <Stop offset="0" stopColor={color} stopOpacity={0} />
          <Stop offset="1" stopColor={color} stopOpacity={1} />
        </SvgLinearGradient>
      </Defs>
      <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gradientId})`} />
    </Svg>
  );
}

const ThemedTrailingActionScrimSvg = withUnistyles(TrailingActionScrimSvg);

const backdropColorMappings: Record<SurfaceBackdrop, (theme: Theme) => { color: string }> = {
  surface0: (theme) => ({ color: theme.glass?.scrim.surface0 ?? theme.colors.surface0 }),
  surface1: (theme) => ({ color: theme.glass?.scrim.surface1 ?? theme.colors.surface1 }),
  surface2: (theme) => ({ color: theme.glass?.scrim.surface2 ?? theme.colors.surface2 }),
  surfaceHover: (theme) => ({
    color: theme.glass?.scrim.surfaceHover ?? theme.colors.surfaceHover,
  }),
  surfaceSelected: (theme) => ({
    color: theme.glass?.scrim.surfaceSelected ?? theme.colors.surfaceSelected,
  }),
  surfaceSidebar: (theme) => ({
    color: theme.glass?.scrim.surfaceSidebar ?? theme.colors.surfaceSidebar,
  }),
  surfaceSidebarHover: (theme) => ({
    color: theme.glass?.scrim.surfaceSidebarHover ?? theme.colors.surfaceSidebarHover,
  }),
  surfaceSidebarSelected: (theme) => ({
    color: theme.glass?.scrim.surfaceSidebarSelected ?? theme.colors.surfaceSidebarSelected,
  }),
};

/** Fades trailing content into the surface beneath an absolutely overlaid action. */
export function TrailingActionScrim({
  backdrop,
  width = SCRIM_WIDTH,
  overhang = NO_OVERHANG,
  testID,
}: {
  backdrop: SurfaceBackdrop;
  /** Covers more than one trailing action; the fade keeps its length. */
  width?: number;
  /** How far the faded content reaches past the container's end; the scrim covers it too. */
  overhang?: LayoutValue;
  testID?: string;
}) {
  // React-generated ids contain characters that are invalid inside SVG fragment references.
  const gradientId = `trailing-action-scrim-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <View style={styles.scrim(width, overhang)} pointerEvents="none" testID={testID}>
      <ThemedTrailingActionScrimSvg
        gradientId={gradientId}
        uniProps={backdropColorMappings[backdrop]}
      />
    </View>
  );
}

const NO_OVERHANG: LayoutValue = 0;

const styles = StyleSheet.create({
  solid: (color: string) => ({ flex: 1, backgroundColor: color }),
  scrim: (width: number, overhang: LayoutValue) => ({
    position: "absolute",
    top: 0,
    bottom: 0,
    right: mapLayout(overhang, (reach) => -reach),
    width: mapLayout(overhang, (reach) => width + reach),
  }),
});
