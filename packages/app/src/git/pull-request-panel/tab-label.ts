/** `otherCount` is how many more pull requests the workspace's other repositories have. */
export function formatPrTabLabel(prNumber: number | null, otherCount = 0): string {
  if (prNumber === null) return "—";
  return otherCount > 0 ? `${prNumber} +${otherCount}` : `${prNumber}`;
}
