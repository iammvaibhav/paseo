import { Platform, type ViewStyle } from "react-native";
import { isWeb } from "@/constants/platform";
import { GLASS_FROST_FILTER_ID } from "@/styles/glass-frost-filter";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import { darkHighlightColors, lightHighlightColors } from "@getpaseo/highlight/themes";
import {
  deriveBorderLadder,
  deriveFilledHover,
  derivePageSurfaceStates,
  deriveSurfaceStates,
  deriveTreeGuide,
} from "./derive-colors";
import { hexColorWithAlpha } from "../utils/color";

export const baseColors = {
  // Base colors
  white: "#ffffff",
  black: "#000000",

  // Zinc scale (primary gray palette)
  zinc: {
    50: "#fafafa",
    100: "#f4f4f5",
    200: "#e4e4e7",
    300: "#d4d4d8",
    400: "#a1a1aa",
    500: "#71717a",
    600: "#52525b",
    700: "#3f3f46",
    800: "#27272a",
    850: "#1a1a1d",
    900: "#18181b",
    950: "#121214",
  },

  // Gray scale
  gray: {
    50: "#f9fafb",
    100: "#f3f4f6",
    200: "#e5e7eb",
    300: "#d1d5db",
    400: "#9ca3af",
    500: "#6b7280",
    600: "#4b5563",
    700: "#374151",
    800: "#1f2937",
    900: "#111827",
  },

  // Slate scale
  slate: {
    200: "#e2e8f0",
  },

  // Blue scale
  blue: {
    50: "#eff6ff",
    100: "#dbeafe",
    200: "#bfdbfe",
    300: "#93c5fd",
    400: "#60a5fa",
    500: "#3b82f6",
    600: "#2563eb",
    700: "#1d4ed8",
    800: "#1e40af",
    900: "#1e3a8a",
    950: "#172554",
  },

  // Green scale
  green: {
    100: "#dcfce7",
    200: "#bbf7d0",
    400: "#4ade80",
    500: "#22c55e",
    600: "#16a34a",
    800: "#166534",
    900: "#14532d",
  },

  // Red scale
  red: {
    100: "#fee2e2",
    200: "#fecaca",
    300: "#fca5a5",
    500: "#ef4444",
    600: "#dc2626",
    800: "#991b1b",
    900: "#7f1d1d",
  },

  // Teal scale
  teal: {
    200: "#99f6e4",
  },

  // Amber scale
  amber: {
    500: "#f59e0b",
    700: "#b45309",
  },

  // Yellow scale
  yellow: {
    400: "#fbbf24",
  },

  // Purple scale
  purple: {
    500: "#a855f7",
    600: "#9333ea",
  },

  // Orange scale
  orange: {
    500: "#f97316",
    600: "#ea580c",
  },
} as const;

// Diff colors — the +/- inside a diff view, where the color *is* the signal and has to
// survive being scanned line by line, so it stays saturated. Light uses muted tones, dark
// uses the brighter palette values.
//
// A diff *stat* — the "+12 −3" footnote next to a title — is not this. It is a status
// signal, so it uses statusSuccess/statusDanger below rather than a tier of its own.
const lightDiffColors = {
  diffAddition: "#15803d", // green-700 — readable on white without screaming
  diffDeletion: "#b91c1c", // red-700
};

const darkDiffColors = {
  diffAddition: "#4ade80", // green-400
  diffDeletion: "#ef4444", // red-500
};

// Status colors — semantic signals for success/danger/warning/merged. There is exactly one
// token per signal, and every status surface uses it: PR state icons, CI check icons and
// pies, diff stats, file-change icons, status badges, usage bars. Status *dots* are the
// exception and have their own band below. A surface does not otherwise get a quieter or
// louder variant of a status color because of where it sits — if a dense list feels loud,
// that is a density or weight problem, not a color problem.
//
// The level is set by the densest consumer, the sidebar workspace list: quiet enough that a
// column of green checks reads as one line of subtitle and the single red row still stands
// out, saturated enough to name the state on its own. Every other surface follows it.
//
// Normalized, not hand-picked. Every color below shares one lightness and one chroma; only
// the hue changes, and each hue is the one that family already had. Chroma is a fixed
// fraction of what sRGB allows at that lightness and hue, because the gamut is lopsided —
// amber runs out of room long before red does, so a literal equal-chroma set leaves amber
// flat and red screaming. Equal fractions is what makes four hues read as one family.
// Regenerate with the same rule rather than nudging one value.
//
// Hues are fixed per family across both themes: success 150, danger 27, warning 70.5,
// merged 300.
const lightStatusColors = {
  // L=0.50, chroma 60% of gamut max
  statusSuccess: "#3e704a",
  statusDanger: "#9d433b",
  statusWarning: "#7b5d39",
  statusMerged: "#7347af",
};

const darkStatusColors = {
  // L=0.70, chroma 55% of gamut max
  statusSuccess: "#6cb17b",
  statusDanger: "#d8847b",
  statusWarning: "#c09664",
  statusMerged: "#a890d5",
};

// Status tints — the fill of a status badge. The status color itself at low opacity, so a
// badge takes its state's hue from the same source as its text and never drifts from it.
// Dark surfaces swallow more of the tint, so the dark band runs a little stronger.
function statusTints(colors: typeof lightStatusColors, alphaHex: string) {
  return {
    statusSuccessTint: `${colors.statusSuccess}${alphaHex}`,
    statusDangerTint: `${colors.statusDanger}${alphaHex}`,
    statusWarningTint: `${colors.statusWarning}${alphaHex}`,
  };
}

const lightStatusTints = statusTints(lightStatusColors, "1f"); // 12%
const darkStatusTints = statusTints(darkStatusColors, "29"); // 16%

// The pill of a command or skill in a prompt: an accent and a tint of that same accent, as strong
// as a status badge's. Its own pair, because Light reads better on a tint in `accent` while links
// and floating buttons stay `accentBright`. A plugin accent may be short or translucent hex.
function promptAccentColors(accent: string, tintAlpha: number) {
  return { promptAccent: accent, promptAccentFill: hexColorWithAlpha(accent, tintAlpha) };
}

// Status *dot* colors — the small filled discs on a sidebar row, and the glyphs that stand in
// for them. Same four hues and the same generation rule as the status colors above, but its
// own band, because a dot is doing a different job than a check icon or a host badge.
//
// A dot is 6pt of solid color with no shape to read and no label attached. At the status
// band's lightness the dots read dimmer than the static text and icons beside them on the same
// row, which is backwards — the dot is the row's state. The loudness comes from chroma: 90% of
// gamut max against the status family's 55-60%.
//
// Lightness is set by hue separation, not by distance from the surface. A dark dot on a light
// surface has plenty of contrast but the four hues collapse into each other at 6pt — dark green,
// dark red, dark amber and dark blue all read as "dark blob", and the point of the dot is telling
// them apart at a glance. So the light band runs as bright as the contrast floor allows: L=0.62
// is the last step where all four clear 3:1 against the sidebar's surface2 (success is the
// binding one at 3.10, and drops under 3 by L=0.64), which is WCAG's non-text minimum for a
// control that carries state.
//
// All four move together. A dot matching its siblings in lightness and chroma says only which
// state the row is in; one that does not says "this row matters more", which is a claim the
// color has no business making. Regenerate the set, never one hue.
//
// 90% and not 100%: at the gamut edge the lopsidedness is worst — green reaches C=0.215 while
// blue manages 0.116 — so the set stops reading as one family and green wins. Red running out
// of chroma as lightness climbs is what caps the dark band at L=0.72; higher turns the failed
// dot pink, and the light band pastels out the same way just above its own cap. Running is blue
// at hue 250, clear of
// identity-colors' blue at 256.6 so a blue host badge and a working dot on the same row do not
// read as related.
const lightStatusDotColors = {
  // L=0.62, chroma 90% of gamut max
  statusDotSuccess: "#299f51",
  statusDotDanger: "#f12e2f",
  statusDotWarning: "#b37824",
  statusDotRunning: "#268ae0",
};

const darkStatusDotColors = {
  // L=0.72, chroma 90% of gamut max
  statusDotSuccess: "#35c264",
  statusDotDanger: "#f7796d",
  statusDotWarning: "#db932e",
  statusDotRunning: "#5caaf6",
};

// Optional component tones. A theme sets one only to move that surface off the token it
// otherwise uses; the builders fall back to that token, so existing themes keep their look.
interface ComponentToneConfig {
  /** User message bubble fill. Defaults to surface3. */
  surfaceUserMessage?: string;
  /** Assistant prose (paragraphs, list items). Defaults to foreground. */
  foregroundProse?: string;
  /** Lines between sidebar groups. Defaults to border. */
  sidebarDivider?: string;
  /** The composer send button. Defaults to accent / accentForeground. */
  primaryAction?: string;
  primaryActionForeground?: string;
}

export interface LightThemeConfig extends ComponentToneConfig {
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceHover?: string;
  surfaceSelected?: string;
  surfaceSidebar: string;
  surfaceSidebarHover?: string;
  surfaceSidebarSelected?: string;
  foregroundSidebarHover?: string;
  foregroundSidebarSelected?: string;
  foreground: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border?: string;
  borderAccent?: string;
  accent: string;
  accentBright: string;
  accentForeground?: string;
  primary: string;
  primaryForeground: string;
  destructive: string;
  terminalBlack: string;
  terminalBrightBlack: string;
  ring?: string;
}

const lightTerminalAnsi = {
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#ffffff",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#f59e0b",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#fafafa",
} as const;

export function buildLightSemanticColors(tint: LightThemeConfig) {
  const surfaceStates = derivePageSurfaceStates({
    surface: tint.surface0,
    foreground: tint.foreground,
    scheme: "light",
  });
  const sidebarStates = deriveSurfaceStates(tint.surfaceSidebar, tint.foreground, "light");
  const borders = deriveBorderLadder({
    surface0: tint.surface0,
    surface1: tint.surface1,
    surface2: tint.surface2,
    foreground: tint.foreground,
    scheme: "light",
    border: tint.border,
    borderAccent: tint.borderAccent,
  });
  const accentForeground = tint.accentForeground ?? tint.surface0;
  const destructiveForeground = tint.surface0;
  return {
    surface0: tint.surface0,
    surface1: tint.surface1,
    surface2: tint.surface2,
    surface3: tint.surface3,
    surface4: tint.surface4,
    surfaceHover: tint.surfaceHover ?? surfaceStates.hover,
    surfaceSelected: tint.surfaceSelected ?? surfaceStates.selected,
    surfaceSidebar: tint.surfaceSidebar,
    surfaceSidebarHover: tint.surfaceSidebarHover ?? sidebarStates.hover,
    surfaceSidebarSelected: tint.surfaceSidebarSelected ?? sidebarStates.selected,
    foregroundSidebarHover: tint.foregroundSidebarHover ?? tint.foregroundExtraMuted,
    foregroundSidebarSelected: tint.foregroundSidebarSelected ?? tint.foregroundExtraMuted,
    treeGuide: deriveTreeGuide(tint.surfaceSidebar, tint.foreground, "light"),
    surfaceWorkspace: tint.surface0,
    // The window root and the main content pane. A glass theme clears the root so the
    // window's vibrancy shows behind the sidebar, and paints the content pane instead.
    surfaceApp: tint.surface0,
    surfaceContent: "transparent",
    // Screens and workspace panes inside the content pane. A glass theme clears them so the
    // content pane's tint shows through.
    surfacePane: tint.surface0,
    surfaceUserMessage: tint.surfaceUserMessage ?? tint.surface3,
    surfaceSegmentThumb: tint.surface0,
    borderSegmentThumb: "transparent",
    interactionHighlight: "rgba(0, 0, 0, 0.06)",

    foreground: tint.foreground,
    foregroundProse: tint.foregroundProse ?? tint.foreground,
    foregroundMuted: tint.foregroundMuted,
    foregroundExtraMuted: tint.foregroundExtraMuted,
    sidebarDivider: tint.sidebarDivider ?? borders.border,
    primaryAction: tint.primaryAction ?? tint.accent,
    primaryActionForeground: tint.primaryActionForeground ?? tint.accentForeground ?? tint.surface0,

    ...borders,

    accent: tint.accent,
    accentHover: deriveFilledHover(tint.accent, accentForeground, "light", tint.surface0),
    accentBright: tint.accentBright,
    // Under a selection that has a thread, and under the one whose box is open.
    threadHighlight: `${tint.accentBright}2e`,
    threadHighlightOpen: `${tint.accentBright}4d`,
    accentForeground,

    destructive: tint.destructive,
    destructiveHover: deriveFilledHover(
      tint.destructive,
      destructiveForeground,
      "light",
      tint.surface0,
    ),
    destructiveForeground,
    success: tint.accent,
    ...promptAccentColors(tint.accent, 0.12),

    background: tint.surface0,
    popover: tint.surface0,
    popoverForeground: tint.foreground,
    primary: tint.primary,
    primaryForeground: tint.primaryForeground,
    mutedForeground: tint.foregroundMuted,
    ring: tint.ring ?? tint.accent,

    ...lightDiffColors,
    ...lightStatusColors,
    ...lightStatusTints,
    ...lightStatusDotColors,

    terminal: {
      background: tint.surface0,
      foreground: tint.foreground,
      cursor: tint.foreground,
      cursorAccent: tint.surface0,
      selectionBackground: "rgba(0, 0, 0, 0.15)",
      selectionForeground: tint.foreground,
      black: tint.terminalBlack,
      ...lightTerminalAnsi,
      brightBlack: tint.terminalBrightBlack,
    },
  };
}

const lightSemanticColors = buildLightSemanticColors({
  surface0: "#ffffff",
  surface1: "#fafafa",
  surface2: "#f4f4f5",
  surface3: "#e4e4e7",
  surface4: "#d4d4d8",
  surfaceSidebar: "#f4f4f5",
  foreground: "#1a1a1e",
  foregroundMuted: "#71717a",
  foregroundExtraMuted: "#a1a1aa",
  accent: "#20744A",
  accentBright: "#239956",
  accentForeground: "#ffffff",
  primary: "#18181b",
  primaryForeground: "#fafafa",
  destructive: "#b04138",
  terminalBlack: "#1a1a1e",
  terminalBrightBlack: "#3f3f46",
});

// ---------------------------------------------------------------------------
// Dark theme variant builder
// ---------------------------------------------------------------------------

export interface DarkThemeConfig extends ComponentToneConfig {
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceHover?: string;
  surfaceSelected?: string;
  surfaceSidebar: string;
  surfaceSidebarHover?: string;
  surfaceSidebarSelected?: string;
  foregroundSidebarHover?: string;
  foregroundSidebarSelected?: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border?: string;
  borderAccent?: string;
  accent: string;
  accentBright: string;
  accentForeground?: string;
  destructive: string;
  terminalBlack: string;
  terminalBrightBlack: string;
  foreground?: string;
  ring?: string;
}

const darkTerminalAnsi = {
  red: "#e07070",
  green: "#5dba80",
  yellow: "#d4a44a",
  blue: "#6a9de0",
  magenta: "#b07ad0",
  cyan: "#4aabb8",
  white: "#d4d4d8",
  brightRed: "#e89090",
  brightGreen: "#7ecf9a",
  brightYellow: "#e0be6e",
  brightBlue: "#8ab4e8",
  brightMagenta: "#c49ae0",
  brightCyan: "#6ec2cc",
  brightWhite: "#f0f0f2",
} as const;

export function buildDarkSemanticColors(tint: DarkThemeConfig) {
  const foreground = tint.foreground ?? "#fafafa";
  const ring = tint.ring ?? tint.accent;
  const surfaceStates = derivePageSurfaceStates({
    surface: tint.surface0,
    foreground,
    scheme: "dark",
  });
  const sidebarStates = deriveSurfaceStates(tint.surfaceSidebar, foreground, "dark");
  const borders = deriveBorderLadder({
    surface0: tint.surface0,
    surface1: tint.surface1,
    surface2: tint.surface2,
    foreground,
    scheme: "dark",
    border: tint.border,
    borderAccent: tint.borderAccent,
  });
  const accentForeground = tint.accentForeground ?? "#ffffff";
  const destructiveForeground = "#ffffff";
  return {
    surface0: tint.surface0,
    surface1: tint.surface1,
    surface2: tint.surface2,
    surface3: tint.surface3,
    surface4: tint.surface4,
    surfaceHover: tint.surfaceHover ?? surfaceStates.hover,
    surfaceSelected: tint.surfaceSelected ?? surfaceStates.selected,
    surfaceSidebar: tint.surfaceSidebar,
    surfaceSidebarHover: tint.surfaceSidebarHover ?? sidebarStates.hover,
    surfaceSidebarSelected: tint.surfaceSidebarSelected ?? sidebarStates.selected,
    foregroundSidebarHover: tint.foregroundSidebarHover ?? tint.foregroundExtraMuted,
    foregroundSidebarSelected: tint.foregroundSidebarSelected ?? tint.foregroundExtraMuted,
    treeGuide: deriveTreeGuide(tint.surfaceSidebar, foreground, "dark"),
    surfaceWorkspace: tint.surface1,
    surfaceApp: tint.surface0,
    surfaceContent: "transparent",
    surfacePane: tint.surface0,
    surfaceUserMessage: tint.surfaceUserMessage ?? tint.surface3,
    surfaceSegmentThumb: tint.surface3,
    borderSegmentThumb: "rgba(255, 255, 255, 0.08)",
    interactionHighlight: "rgba(255, 255, 255, 0.08)",

    foreground,
    foregroundProse: tint.foregroundProse ?? foreground,
    foregroundMuted: tint.foregroundMuted,
    foregroundExtraMuted: tint.foregroundExtraMuted,
    sidebarDivider: tint.sidebarDivider ?? borders.border,
    primaryAction: tint.primaryAction ?? tint.accent,
    primaryActionForeground: tint.primaryActionForeground ?? tint.accentForeground ?? "#ffffff",

    ...borders,

    accent: tint.accent,
    accentHover: deriveFilledHover(tint.accent, accentForeground, "dark", tint.surface0),
    accentBright: tint.accentBright,
    threadHighlight: `${tint.accentBright}33`,
    threadHighlightOpen: `${tint.accentBright}59`,
    accentForeground,

    destructive: tint.destructive,
    destructiveHover: deriveFilledHover(
      tint.destructive,
      destructiveForeground,
      "dark",
      tint.surface0,
    ),
    destructiveForeground,
    success: tint.accent,
    ...promptAccentColors(tint.accentBright, 0.16),

    // Legacy aliases (for gradual migration)
    background: tint.surface0,
    popover: tint.surface2,
    popoverForeground: foreground,
    primary: foreground,
    primaryForeground: tint.surface0,
    mutedForeground: tint.foregroundMuted,
    ring,

    ...darkDiffColors,
    ...darkStatusColors,
    ...darkStatusTints,
    ...darkStatusDotColors,

    terminal: {
      background: tint.surface0,
      foreground,
      cursor: foreground,
      cursorAccent: tint.surface0,
      selectionBackground: "rgba(255, 255, 255, 0.2)",
      selectionForeground: foreground,
      black: tint.terminalBlack,
      ...darkTerminalAnsi,
      brightBlack: tint.terminalBrightBlack,
    },
  };
}

// ---------------------------------------------------------------------------
// Dark tint definitions
// ---------------------------------------------------------------------------

// Paseo — subtle teal-green tint (default)
const paseoDarkColors = buildDarkSemanticColors({
  surface0: "#181B1A",
  surface1: "#1E2120",
  surface2: "#272A29",
  surface3: "#434645",
  surface4: "#595B5B",
  surfaceSidebar: "#141716",
  foregroundMuted: "#A1A5A4",
  foregroundExtraMuted: "#717574",
  accent: "#20744A",
  accentBright: "#7ccba0",
  destructive: "#c64f43", // warm red, hue ~7 — reads as red (not pink) against the green tint
  terminalBlack: "#141716",
  terminalBrightBlack: "#434645",
});

// Zinc — neutral gray, no tint
const zincDarkColors = buildDarkSemanticColors({
  surface0: "#18181b",
  surface1: "#1f1f22",
  surface2: "#27272a",
  surface3: "#3f3f46",
  surface4: "#52525b",
  surfaceSidebar: "#131316",
  foregroundMuted: "#a1a1aa",
  foregroundExtraMuted: "#71717a",
  accent: "#e4e4e7",
  accentBright: "#fafafa",
  accentForeground: "#18181b", // monochrome zinc accent is near-white — needs dark text
  destructive: "#c44a4a", // neutral red, hue 0 — clearly red without screaming
  terminalBlack: "#131316",
  terminalBrightBlack: "#3f3f46",
});

// Midnight — subtle blue tint
const midnightDarkColors = buildDarkSemanticColors({
  surface0: "#161820",
  surface1: "#1c1e27",
  surface2: "#252731",
  surface3: "#3c3e4c",
  surface4: "#535564",
  surfaceSidebar: "#121420",
  foregroundMuted: "#9a9db0",
  foregroundExtraMuted: "#6b6e82",
  accent: "#3b6fcf",
  accentBright: "#7eaaeb",
  destructive: "#c44a52", // red with a hint of cool lean against the blue tint
  terminalBlack: "#121420",
  terminalBrightBlack: "#3c3e4c",
});

// Claude — warm neutral with subtle orange undertone
const claudeDarkColors = buildDarkSemanticColors({
  surface0: "#1f1f1e",
  surface1: "#262523",
  surface2: "#2f2d2b",
  surface3: "#4a4745",
  surface4: "#605d5b",
  surfaceSidebar: "#1a1918",
  foregroundMuted: "#ada9a5",
  foregroundExtraMuted: "#78746f",
  accent: "#d97757",
  accentBright: "#e89a7f",
  destructive: "#cf513e", // warm orange-red, hue ~10 — sits with the Claude orange accent
  terminalBlack: "#1a1918",
  terminalBrightBlack: "#4a4745",
});

// Ghostty — blue-tinted dark based on Ghostty default background
const ghosttyDarkColors = buildDarkSemanticColors({
  surface0: "#282c34",
  surface1: "#2f333d",
  surface2: "#383c48",
  surface3: "#4a4f5e",
  surface4: "#5b6175",
  surfaceSidebar: "#21252d",
  foregroundMuted: "#c8ccd8",
  foregroundExtraMuted: "#a0a4b2",
  accent: "#3570e0", // dark enough to carry white text on filled buttons
  accentBright: "#b4d0fc",
  destructive: "#c44a55", // red with slight cool lean against the slate-blue surfaces
  terminalBlack: "#21252d",
  terminalBrightBlack: "#4a4f5e",
});

// Mono — neutral gray with no tint and a blue accent, after the MonoCode desktop app.
// Values are MonoCode's ink-over-background mixes flattened onto #171717: borders are 7% ink,
// selection 10%, idle labels 55%, prose 78%. Sidebar groups separate by spacing, not lines,
// and the send button is a white key rather than an accent fill.
const monoDarkColors = buildDarkSemanticColors({
  surface0: "#171717",
  surface1: "#1e1e1e",
  surface2: "#2a2a2a",
  surface3: "#3a3a3a",
  surface4: "#4d4d4d",
  surfaceSidebar: "#141414",
  surfaceUserMessage: "#2c2c2c",
  foreground: "#ebebeb",
  foregroundProse: "#c9c9c9",
  foregroundMuted: "#8c8c8c",
  foregroundExtraMuted: "#636363",
  border: "#262626",
  borderAccent: "#2e2e2e",
  sidebarDivider: "transparent",
  accent: "#1f7ce0", // hsl(211 76% 50%): white label text clears 4:1 on the fill
  accentBright: "#6aaef8",
  primaryAction: "#f5f5f5",
  primaryActionForeground: "#171717",
  destructive: "#c44a4a",
  terminalBlack: "#141414",
  terminalBrightBlack: "#3a3a3a",
});

// Nikus — warm charcoal with warm cream text and muted gold accent (inspired by @nikuscs)
const nikusDarkColors = buildDarkSemanticColors({
  surface0: "#222222",
  surface1: "#262626",
  surface2: "#2f2e2c",
  surface3: "#42403c",
  surface4: "#58554f",
  surfaceSidebar: "#222222",
  foreground: "#dad7cb",
  foregroundMuted: "#9b968c",
  foregroundExtraMuted: "#75716a",
  accent: "#e1cd81",
  accentBright: "#ecdca0",
  accentForeground: "#1e1d1b", // warm muted gold accent needs dark charcoal foreground for contrast
  destructive: "#c75044",
  terminalBlack: "#1b1b19",
  terminalBrightBlack: "#4e4c47",
});

export const SPACING = {
  0: 0,
  0.5: 2,
  1: 4,
  1.5: 6,
  2: 8,
  3: 12,
  3.5: 14,
  4: 16,
  6: 24,
  7: 28,
  8: 32,
  12: 48,
  16: 64,
  20: 80,
  24: 96,
  32: 128,
} as const;

export const FONT_SIZE = {
  // `xs` was dropped from the upstream ramp when the appearance base size landed,
  // but the fork's Mission Control surfaces still reference it; keep it as a
  // synonym of the smallest ramp step so both sides typecheck.
  xs: 12,
  code: 12,
  content: 15,
  sm: 12,
  base: 14,
  lg: 16,
  xl: 18,
  "2xl": 20,
  "3xl": 22,
  "4xl": 26,
} as const;

export const LINE_HEIGHT = {
  diff: 22,
} as const;

export const ICON_SIZE = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
} as const;

export const ICON_STROKE_WIDTH = 1.5;

export const FONT_WEIGHT = {
  normal: "normal" as const,
  medium: "500" as const,
  semibold: "600" as const,
  bold: "bold" as const,
} as const;

export const BORDER_RADIUS = {
  none: 0,
  sm: 2,
  base: 4,
  md: 6,
  lg: 8,
  xl: 12,
  "2xl": 16,
  full: 9999,
} as const;

export const BORDER_WIDTH = {
  0: 0,
  1: 1,
  2: 2,
} as const;

export const OPACITY = {
  0: 0,
  50: 0.5,
  100: 1,
} as const;

// Platform default font stacks — copied verbatim from constants/theme.ts `Fonts`
// (sans -> ui, mono -> mono). These seed the dynamic `fontFamily` theme token and
// are the fallback an empty user-supplied family resolves to at apply time.
//
// The macOS app runs on GPUI, which looks families up by name. "normal" matches
// no macOS family and falls back to Helvetica. gpui::font_name_with_fallbacks
// maps ".SystemUIFont" to ".AppleSystemUIFont" (San Francisco).
export const DEFAULT_UI_FONT_STACK: string = Platform.select({
  ios: "system-ui",
  macos: ".SystemUIFont",
  default: "normal",
  web: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
});

export const DEFAULT_MONO_FONT_STACK: string = Platform.select({
  ios: "ui-monospace",
  default: "monospace",
  web: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
});

// Chat and markdown content column; the appearance updater patches the user's width in.
export const DEFAULT_CONTENT_MAX_WIDTH = 820;

// On web Unistyles puts string tokens in CSS variables, so mounted content
// receives width changes without regenerating its classes. The px string is
// emitted as CSS by Unistyles. Native always receives a number or percentage.
export function themeContentMaxWidth(
  width: number | undefined,
): NonNullable<ViewStyle["maxWidth"]> {
  return isWeb && width !== undefined
    ? (`${width}px` as NonNullable<ViewStyle["maxWidth"]>)
    : (width ?? "100%");
}

// `fontSize`, `fontFamily`, `lineHeight`, and `contentMaxWidth` are deliberately widened to plain
// `number`/`string` (not narrowed by `as const`) so the appearance updater can patch
// them at runtime via `UnistylesRuntime.updateTheme`. The remaining tokens keep their
// literal types.
interface CommonTheme {
  spacing: typeof SPACING;
  fontSize: Record<keyof typeof FONT_SIZE, number>;
  fontFamily: { ui: string; mono: string };
  lineHeight: Record<keyof typeof LINE_HEIGHT, number>;
  contentMaxWidth: ReturnType<typeof themeContentMaxWidth>;
  iconSize: typeof ICON_SIZE;
  fontWeight: typeof FONT_WEIGHT;
  borderRadius: typeof BORDER_RADIUS;
  borderWidth: typeof BORDER_WIDTH;
  opacity: typeof OPACITY;
}

const commonTheme: CommonTheme = {
  spacing: SPACING,
  fontSize: FONT_SIZE,
  fontFamily: { ui: DEFAULT_UI_FONT_STACK, mono: DEFAULT_MONO_FONT_STACK },
  lineHeight: LINE_HEIGHT,
  contentMaxWidth: themeContentMaxWidth(DEFAULT_CONTENT_MAX_WIDTH),
  iconSize: ICON_SIZE,
  fontWeight: FONT_WEIGHT,
  borderRadius: BORDER_RADIUS,
  borderWidth: BORDER_WIDTH,
  opacity: OPACITY,
};

const darkShadow = {
  sm: {
    shadowColor: "rgba(0, 0, 0, 0.25)",
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 4,
    elevation: 2,
  },
  md: {
    shadowColor: "rgba(0, 0, 0, 0.20)",
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 8,
    elevation: 8,
  },
  lg: {
    shadowColor: "rgba(0, 0, 0, 0.40)",
    shadowOffset: { width: 0, height: 12 },
    shadowRadius: 24,
    elevation: 8,
  },
} as const;

/**
 * How a glass theme paints over the macOS window vibrancy. Opaque themes have none.
 *
 * Inside a glass theme the region fills (`surface0`, `surfaceSidebar`, the pane surfaces) are
 * cleared, so the window root and the content pane carry the only tints, and the raised fills
 * (`surface1`…`surface4`) are light washes. Surfaces that float over content or cover it cannot
 * be a wash: they read through to whatever is under them.
 */
export interface GlassTreatment {
  /**
   * Transient surfaces over content (menus, popovers, tooltips, hover cards, dialogs, toasts):
   * lighter than the pane so they stand out, with the content under them frosted.
   */
  floating: string;
  /**
   * The frost under `floating`: the SVG filter in `styles/glass-frost-filter.ts`. A plain
   * `blur()` darkens where the page behind is transparent.
   */
  floatingBackdropFilter: string;
  floatingBorder: string;
  /**
   * Overlays that stay mounted over content (composer pills, the scroll-to-bottom button).
   * Dense instead of frosted: while any `backdrop-filter` is on screen, Chromium composites the
   * whole frame on the slower non-CoreAnimation path, so it must stay off long-lived elements.
   */
  overlay: string;
  /** An `overlay` in its active or pressed state. */
  overlayRaised: string;
  /** Surfaces that must hide what scrolls under them, such as sticky headers. */
  cover: string;
  /**
   * What a translucent fill looks like once composited over the window, for knockouts and
   * trailing-action scrims. Both repaint the fill over something, and a translucent fill painted
   * twice shows as a lighter band, so they paint this opaque estimate instead. Sidebar rows do not
   * scrim in a glass theme: their hover fill is a wash, so the label fades out under its trailing
   * actions through a mask (`SidebarWorkspaceRowContent`).
   */
  scrim: Record<SurfaceBackdrop, string>;
  /** Board lanes in the itsaplan embed: the faintest wash, a step below the page. */
  boardLane: string;
}

export function buildDarkTheme(semanticColors: ReturnType<typeof buildDarkSemanticColors>) {
  return {
    colorScheme: "dark" as const,
    colors: {
      ...semanticColors,
      palette: baseColors,
      syntax: darkHighlightColors,
    },
    shadow: darkShadow,
    glass: null as GlassTreatment | null,
    ...commonTheme,
  } as const;
}

export const darkTheme = buildDarkTheme(paseoDarkColors);
export const darkZincTheme = buildDarkTheme(zincDarkColors);
export const darkMidnightTheme = buildDarkTheme(midnightDarkColors);
export const darkClaudeTheme = buildDarkTheme(claudeDarkColors);
export const darkGhosttyTheme = buildDarkTheme(ghosttyDarkColors);
export const darkMonoTheme = buildDarkTheme(monoDarkColors);

// Mono on a macOS window with sidebar vibrancy. Only the desktop app on macOS selects it
// (see appearance/provider.tsx): anywhere else the cleared fills would show the page body.
// The window root carries the sidebar tint and the content pane adds its own over it, so the
// chat reads denser than the sidebar. Every region fill inside is cleared and the raised fills
// are white washes, so nothing stacks into an opaque block. See `GlassTreatment`.
export const GLASS_THEME_NAME = "darkMonoGlass";
/**
 * The user-tunable strengths of the glass theme, in percent (Settings → Appearance → Glass).
 * The chat area sits over the window, so its tint adds to `window`: it always reads denser
 * than the sidebar.
 */
export interface GlassTuning {
  /** Opacity of the tint over the window vibrancy; the sidebar shows only this. */
  window: number;
  /** Opacity of the extra tint over the chat and editor area. */
  chat: number;
  /**
   * How dark the window and chat tints are, independent of their opacity: a see-through window
   * can still read dark. 0 is a grey tint, 100 is black.
   */
  darkness: number;
  /** Menus, popovers, tooltips, hover cards (frosted). */
  floating: number;
  /** Composer pills and other overlays that stay over the transcript (not frosted). */
  overlay: number;
  /** Strength of the light washes on code blocks, tables, composer, and user messages. */
  panels: number;
}

export const DEFAULT_GLASS_TUNING: GlassTuning = {
  window: 45,
  chat: 70,
  darkness: 50,
  floating: 42,
  overlay: 95,
  panels: 100,
};

function glassAlpha(percent: number, scale = 1): number {
  return Math.round(Math.min(Math.max(percent / 100, 0), 1) * scale * 1000) / 1000;
}

/** The colors a glass tuning changes. Applied over the registered glass theme at runtime. */
export function resolveGlassColors(tuning: GlassTuning) {
  const wash = (alpha: number) => `rgba(255, 255, 255, ${glassAlpha(tuning.panels, alpha)})`;
  const floating = `rgba(58, 58, 58, ${glassAlpha(tuning.floating)})`;
  // 50% darkness is the original #141414 window tint; the chat tint stays 3 steps lighter.
  const shade = Math.round(40 * (1 - Math.min(Math.max(tuning.darkness, 0), 100) / 100));
  const chatShade = Math.min(shade + 3, 255);
  return {
    colors: {
      surfaceApp: `rgba(${shade}, ${shade}, ${shade}, ${glassAlpha(tuning.window)})`,
      surfaceContent: `rgba(${chatShade}, ${chatShade}, ${chatShade}, ${glassAlpha(tuning.chat)})`,
      surface1: wash(0.045),
      surface2: wash(0.08),
      surface3: wash(0.12),
      surface4: wash(0.16),
      surfaceUserMessage: wash(0.09),
      popover: floating,
    },
    glass: {
      floating,
      floatingBackdropFilter: `url(#${GLASS_FROST_FILTER_ID})`,
      floatingBorder: "rgba(255, 255, 255, 0.12)",
      overlay: `rgba(46, 46, 46, ${glassAlpha(tuning.overlay)})`,
      overlayRaised: `rgba(60, 60, 60, ${glassAlpha(tuning.overlay, 1.01)})`,
      cover: "rgba(28, 28, 28, 0.94)",
      scrim: {
        surface0: "#1b1b1b",
        surface1: "#222222",
        surface2: "#282828",
        surfaceHover: "#262626",
        surfaceSelected: "#2e2e2e",
        surfaceSidebar: "#1c1c1c",
        surfaceSidebarHover: "#262626",
        surfaceSidebarSelected: "#2e2e2e",
      },
      boardLane: wash(0.025),
    } satisfies GlassTreatment,
  };
}

const defaultGlassColors = resolveGlassColors(DEFAULT_GLASS_TUNING);

export const darkMonoGlassTheme = {
  ...buildDarkTheme({
    ...monoDarkColors,
    ...defaultGlassColors.colors,
    surface0: "transparent",
    surfaceSidebar: "transparent",
    // Washes like the raised fills, so the wallpaper shows through a hovered or selected row. On
    // a neutral backdrop they land on the scrim estimates above.
    surfaceSidebarHover: "rgba(255, 255, 255, 0.06)",
    surfaceSidebarSelected: "rgba(255, 255, 255, 0.09)",
    surfaceWorkspace: "transparent",
    surfacePane: "transparent",
  }),
  glass: defaultGlassColors.glass,
};

interface GlassFloatingStyle {
  backgroundColor?: string;
  borderColor?: string;
}

/**
 * Frosted fill for a transient floating surface in a glass theme; empty for opaque themes, which
 * keep their own fill. Only for surfaces that close again: see `GlassTreatment.overlay`.
 */
export function glassFloatingStyle(theme: Theme): GlassFloatingStyle {
  if (!theme.glass) return {};
  // `backdropFilter` is a web style key react-native's style types do not declare.
  return {
    backgroundColor: theme.glass.floating,
    borderColor: theme.glass.floatingBorder,
    backdropFilter: theme.glass.floatingBackdropFilter,
  } as GlassFloatingStyle;
}

/** Dense fill for a glass overlay that stays mounted over content; empty for opaque themes. */
export function glassOverlayStyle(theme: Theme): GlassFloatingStyle {
  if (!theme.glass) return {};
  return {
    backgroundColor: theme.glass.overlay,
    borderColor: theme.glass.floatingBorder,
  };
}

export const darkNikusTheme = buildDarkTheme(nikusDarkColors);

// Pure black — zero-luminance background with high-contrast surfaces. A control over the
// workspace surface (`surface2` on `surface1`) steps by a contrast ratio of 1.12, the step Paseo
// dark has there; the old `#111111` gave half of it.
const pureBlackDarkColors = buildDarkSemanticColors({
  surface0: "#000000",
  surface1: "#0a0a0a",
  surface2: "#181818",
  surface3: "#303030",
  surface4: "#454545",
  surfaceSidebar: "#000000",
  foregroundMuted: "#a1a1aa",
  foregroundExtraMuted: "#71717a",
  accent: "#20744A",
  accentBright: "#7ccba0",
  destructive: "#c44a4a",
  terminalBlack: "#595959",
  terminalBrightBlack: "#8a8a8a",
});

export const darkPureBlackTheme = buildDarkTheme(pureBlackDarkColors);

const lightShadow = {
  sm: {
    shadowColor: "rgba(0, 0, 0, 0.08)",
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 8,
    elevation: 2,
  },
  md: {
    shadowColor: "rgba(0, 0, 0, 0.04)",
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 16,
    elevation: 4,
  },
  lg: {
    shadowColor: "rgba(0, 0, 0, 0.08)",
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 24,
    elevation: 8,
  },
} as const;

export function buildLightTheme(semanticColors: ReturnType<typeof buildLightSemanticColors>) {
  return {
    colorScheme: "light" as const,
    colors: {
      ...semanticColors,
      palette: baseColors,
      syntax: lightHighlightColors,
    },
    shadow: lightShadow,
    glass: null as GlassTreatment | null,
    ...commonTheme,
  } as const;
}

export const lightTheme = buildLightTheme(lightSemanticColors);

// Keep compatibility with existing code
export const theme = darkTheme;

export const THEME_OPTIONS = [
  {
    name: "light",
    group: "primary",
    unistylesName: "light",
    theme: lightTheme,
    swatch: "#ffffff",
  },
  {
    name: "dark",
    group: "primary",
    unistylesName: "darkTeal",
    theme: darkTheme,
    swatch: "#2D8B62",
  },
  { name: "system", group: "primary" },
  {
    name: "mono",
    group: "variant",
    unistylesName: "darkMono",
    theme: darkMonoTheme,
    swatch: "#459bf7",
  },
  {
    name: "zinc",
    group: "variant",
    unistylesName: "darkZinc",
    theme: darkZincTheme,
    swatch: "#808080",
  },
  {
    name: "midnight",
    group: "variant",
    unistylesName: "darkMidnight",
    theme: darkMidnightTheme,
    swatch: "#4A6BA8",
  },
  {
    name: "claude",
    group: "variant",
    unistylesName: "darkClaude",
    theme: darkClaudeTheme,
    swatch: "#D97757",
  },
  {
    name: "ghostty",
    group: "variant",
    unistylesName: "darkGhostty",
    theme: darkGhosttyTheme,
    swatch: "#8caaee",
  },
  {
    name: "nikus",
    group: "variant",
    unistylesName: "darkNikus",
    theme: darkNikusTheme,
    swatch: "#E1CD81",
  },
  {
    name: "pureBlack",
    group: "variant",
    unistylesName: "darkPureBlack",
    theme: darkPureBlackTheme,
    swatch: "#000000",
  },
] as const;

export const PLUGIN_THEME_PREFERENCE = "plugin";
export const PLUGIN_THEME_NAMES = {
  light: "pluginLight",
  dark: "pluginDark",
} as const;

/**
 * The looks that follow the OS. Each is Light on a light OS and the theme named here on a dark one.
 * Installs from before `system` have `auto` saved and keep its teal dark side. The picker never
 * offers `auto` to anyone else, but the value stays valid for as long as those installs do.
 */
export const SYSTEM_DARK_THEMES = {
  system: darkPureBlackTheme,
  auto: darkTheme,
} as const;
export type SystemThemePreference = keyof typeof SYSTEM_DARK_THEMES;

export type ThemePreference =
  | (typeof THEME_OPTIONS)[number]["name"]
  | SystemThemePreference
  | typeof PLUGIN_THEME_PREFERENCE;
export type ThemeName = Exclude<
  ThemePreference,
  SystemThemePreference | typeof PLUGIN_THEME_PREFERENCE
>;

/** What a new install starts on, and what shows when a plugin theme is gone. */
export const DEFAULT_THEME_PREFERENCE = "system" satisfies ThemePreference;

export function isSystemThemePreference(
  preference: ThemePreference,
): preference is SystemThemePreference {
  return preference in SYSTEM_DARK_THEMES;
}

type ConcreteThemeOption = Exclude<(typeof THEME_OPTIONS)[number], { name: "system" }>;
export type Theme = ConcreteThemeOption["theme"];

const CONCRETE_THEME_OPTIONS = THEME_OPTIONS.filter(
  (option): option is ConcreteThemeOption => option.name !== "system",
);

type ThemeToUnistyles = {
  [Name in ThemeName]: Extract<ConcreteThemeOption, { name: Name }>["unistylesName"];
};

type ThemeSwatches = {
  [Name in ThemeName]: Extract<ConcreteThemeOption, { name: Name }>["swatch"];
};

type RegisteredThemes = {
  [Option in ConcreteThemeOption as Option["unistylesName"]]: Option["theme"];
} & {
  dark: typeof darkTheme;
  pluginLight: typeof lightTheme;
  pluginDark: typeof darkTheme;
  darkMonoGlass: typeof darkMonoGlassTheme;
};

export const THEME_TO_UNISTYLES = Object.fromEntries(
  CONCRETE_THEME_OPTIONS.map((option) => [option.name, option.unistylesName]),
) as ThemeToUnistyles;

export const THEME_SWATCHES = Object.fromEntries(
  CONCRETE_THEME_OPTIONS.map((option) => [option.name, option.swatch]),
) as ThemeSwatches;

export const REGISTERED_THEMES = {
  ...Object.fromEntries(
    CONCRETE_THEME_OPTIONS.map((option) => [option.unistylesName, option.theme]),
  ),
  // Unistyles shows `light` and `dark` while it follows the OS. Default `dark` to the
  // pure-black System look so first paint matches new installs before settings load.
  dark: SYSTEM_DARK_THEMES.system,
  [PLUGIN_THEME_NAMES.light]: lightTheme,
  [PLUGIN_THEME_NAMES.dark]: darkTheme,
  [GLASS_THEME_NAME]: darkMonoGlassTheme,
} as RegisteredThemes;

export function getNextThemePreference(current: ThemePreference): ThemePreference {
  const position = isSystemThemePreference(current) ? "system" : current;
  const currentIndex = THEME_OPTIONS.findIndex((option) => option.name === position);
  const nextIndex = (currentIndex + 1) % THEME_OPTIONS.length;
  return THEME_OPTIONS[nextIndex]?.name ?? THEME_OPTIONS[0].name;
}
