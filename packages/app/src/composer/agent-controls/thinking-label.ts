interface ThinkingLabelOption {
  id: string;
  label: string;
}

/**
 * The thinking control's label. While the selected option is one the provider resolves itself
 * (OMP's "auto"), the level it picked for the current turn follows in parentheses: "Auto (High)".
 */
export function formatThinkingLabel(input: {
  options: readonly ThinkingLabelOption[] | undefined;
  selectedId: string | undefined;
  resolvedId: string | null | undefined;
  fallback: string;
}): string {
  const { options, selectedId, resolvedId, fallback } = input;
  const label = options?.find((option) => option.id === selectedId)?.label ?? fallback;
  if (!resolvedId || resolvedId === selectedId) return label;
  const resolvedLabel =
    options?.find((option) => option.id === resolvedId)?.label ??
    resolvedId.charAt(0).toUpperCase() + resolvedId.slice(1);
  return `${label} (${resolvedLabel})`;
}
