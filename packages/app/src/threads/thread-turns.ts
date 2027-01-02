/**
 * The thread a click on their common text opens: the most recent one, then the next with every
 * further click. Null when the only one is active already. `found` has the most recent one last.
 */
export function threadToOpen(
  found: readonly string[],
  isActive: (id: string) => boolean,
): string | null {
  const recentFirst = found.toReversed();
  const at = recentFirst.findIndex(isActive);
  if (recentFirst.length === 0 || (at === 0 && recentFirst.length === 1)) return null;
  return recentFirst[(at + 1) % recentFirst.length]!;
}
