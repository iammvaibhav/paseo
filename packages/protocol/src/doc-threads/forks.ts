/**
 * Providers whose agents can answer a thread from a fork, and the mode that holds the fork to
 * reading: it asks before anything else runs, and the daemon refuses.
 */
const READ_ONLY_FORK_MODES: Record<string, string> = { omp: "ask", claude: "default" };

export function canForkForThread(provider: string): boolean {
  return Object.hasOwn(READ_ONLY_FORK_MODES, provider);
}

export function readOnlyForkMode(provider: string): string | null {
  return canForkForThread(provider) ? READ_ONLY_FORK_MODES[provider]! : null;
}
