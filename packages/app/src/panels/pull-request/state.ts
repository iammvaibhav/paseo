export function resolvePullRequestContentState(input: {
  data: unknown;
  error: Error | null;
  isLoading: boolean;
}): "ready" | "error" | "loading" | "empty" {
  if (input.data) return "ready";
  if (input.error) return "error";
  if (input.isLoading) return "loading";
  return "empty";
}
