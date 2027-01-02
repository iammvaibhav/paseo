/** Providers whose agents can be copied with their history to answer a thread. */
const FORKING_PROVIDERS: ReadonlySet<string> = new Set(["omp", "claude"]);

export function canForkForThread(provider: string): boolean {
  return FORKING_PROVIDERS.has(provider);
}
