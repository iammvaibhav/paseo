import type { Theme } from "@/styles/theme";

export const COMPACT_INPUT_MAX_HEIGHT = 160;

/** Height of one line of composer text. */
export function composerLineHeight(theme: Theme): number {
  return theme.fontSize.content * 1.4;
}
