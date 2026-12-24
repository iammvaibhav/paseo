import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const SummaryDraftSchema = z.strictObject({
  text: z.string(),
  /** As the fork wrote it. */
  original: z.string(),
  /** How many messages the thread had then. */
  messages: z.number(),
  isOpen: z.boolean(),
});
const ThreadDraftSchema = z.strictObject({
  text: z.string().optional(),
  byFork: z.boolean().optional(),
  summary: SummaryDraftSchema.optional(),
});
const PersistedSchema = z.strictObject({ drafts: z.record(z.string(), ThreadDraftSchema) });

export type SummaryDraft = z.infer<typeof SummaryDraftSchema>;
export type ThreadDraft = z.infer<typeof ThreadDraftSchema>;

const MAX_DRAFTS = 100;
const NO_DRAFT: ThreadDraft = {};

/**
 * What the user wrote in a thread and has not sent. It outlives the box: closing it, another
 * frame for it after a resize, and an app reload.
 */
export const useThreadDrafts = create<{
  drafts: Record<string, ThreadDraft>;
  update(key: string, change: Partial<ThreadDraft>): void;
}>()(
  persist(
    (set) => ({
      drafts: {},
      update: (key, change) =>
        set(({ drafts }) => {
          const { [key]: previous, ...others } = drafts;
          const next = { ...previous, ...change };
          if (!next.text && !next.byFork && !next.summary) return { drafts: others };
          // Re-inserted last, so the oldest are dropped first.
          const kept = Object.entries(others).slice(1 - MAX_DRAFTS);
          return { drafts: { ...Object.fromEntries(kept), [key]: next } };
        }),
    }),
    {
      name: "thread-drafts",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedSchema),
      partialize: ({ drafts }) => ({ drafts }),
      version: 1,
    },
  ),
);

export function useThreadDraft(key: string): ThreadDraft {
  return useThreadDrafts((state) => state.drafts[key] ?? NO_DRAFT);
}

/** Whether the thread went on after the summary was written, so it may miss a decision. */
export function isSummaryBehind(summary: SummaryDraft, messageCount: number): boolean {
  return messageCount > summary.messages;
}

/**
 * Whether "summarize" opens the summary that is there. A new one replaces it only when it is
 * behind and the user has not changed a word of it.
 */
export function keepsSummary(
  summary: SummaryDraft | undefined,
  messageCount: number,
): summary is SummaryDraft {
  if (!summary) return false;
  return summary.text !== summary.original || !isSummaryBehind(summary, messageCount);
}
