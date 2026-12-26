const CLEAR_AFTER_MS = 60_000;

function osType(name: string): string {
  return `electron application/osclipboard;format="${name}"`;
}

/** Clipboard managers on macOS skip an item that carries this type (nspasteboard.org). */
export const CONCEALED_TYPE = osType("org.nspasteboard.ConcealedType");
/** Marks our own copy, so clearing it needs no look at what the clipboard holds. */
export const SECRET_MARKER_TYPE = osType("sh.paseo.secret");

export interface SecretClipboardDependencies {
  clipboard: {
    /** All types land on the clipboard in one step. */
    write(items: Record<string, string>): Promise<void>;
    has(type: string): Promise<boolean>;
    clear(): void;
  };
  warn(event: string, details: Record<string, unknown>): void;
}

export interface SecretClipboard {
  copy(text: unknown): Promise<{ clearsAfterMs: number }>;
}

/** Copies secrets so that clipboard managers skip them, and clears them after a minute. */
export function createSecretClipboard(dependencies: SecretClipboardDependencies): SecretClipboard {
  const { clipboard, warn } = dependencies;
  let timer: NodeJS.Timeout | undefined;

  async function clearOwnCopy(): Promise<void> {
    try {
      // Anything copied since then replaced the marker too, and stays.
      if (await clipboard.has(SECRET_MARKER_TYPE)) clipboard.clear();
    } catch (error) {
      warn("clear-failed", { error });
    }
  }

  return {
    async copy(text) {
      if (typeof text !== "string" || text.length === 0) throw new Error("Nothing to copy");
      await clipboard.write({
        "text/plain": text,
        [CONCEALED_TYPE]: "1",
        [SECRET_MARKER_TYPE]: "1",
      });
      clearTimeout(timer);
      timer = setTimeout(() => void clearOwnCopy(), CLEAR_AFTER_MS);
      return { clearsAfterMs: CLEAR_AFTER_MS };
    },
  };
}
