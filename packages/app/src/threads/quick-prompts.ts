import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import type { KeyboardFocusScope } from "@/keyboard";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

export const THREAD_KEYS = ["e", "p", "d"] as const;
export type ThreadKey = (typeof THREAD_KEYS)[number];
export const THREAD_LABELS = { e: "Explain", p: "Proof", d: "Do it" };
export const DEFAULT_PROMPTS = {
  e: "Explain this simply: what it means, why it matters here, and what it means for me. Plain words, no jargon, a small example if it helps. At most about 100 words.",
  p: "Is this proven? Say what it's based on (log, file, test, source) and give the evidence. Look it up if you haven't. Mark clearly what is a guess.",
  d: "Let's do it.",
};

const schema = z.strictObject({ prompts: z.partialRecord(z.enum(THREAD_KEYS), z.string()) });
type Prompts = z.infer<typeof schema>["prompts"];

export const useThreadPrompts = create<{
  prompts: Prompts;
  save(key: ThreadKey, text: string): void;
}>()(
  persist(
    (set) => ({
      prompts: {},
      save: (key, text) =>
        set(({ prompts }) => {
          const next = { ...prompts };
          if (text.trim()) next[key] = text.trim();
          else delete next[key];
          return { prompts: next };
        }),
    }),
    {
      name: "thread-prompts",
      storage: createValidatedPersistStorage(AsyncStorage, schema),
      partialize: ({ prompts }) => ({ prompts }),
    },
  ),
);

export function threadPrompt(key: ThreadKey): string {
  return useThreadPrompts.getState().prompts[key] ?? DEFAULT_PROMPTS[key];
}

/** The body stays intact on the host, including for clients without quick prompts. */
export function promptLabel(body: string): string | undefined {
  const key = THREAD_KEYS.find(
    (letter) => DEFAULT_PROMPTS[letter] === body || threadPrompt(letter) === body,
  );
  return key && THREAD_LABELS[key];
}

export function threadKey(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "repeat"
    | "isComposing"
    | "isTrusted"
    | "defaultPrevented"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
  >,
  scope: KeyboardFocusScope,
): ThreadKey | undefined {
  if (
    scope !== "other" ||
    !event.isTrusted ||
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  const key = event.key.toLowerCase();
  return THREAD_KEYS.find((candidate) => candidate === key);
}
