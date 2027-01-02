import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { NO_FILTERS, type TopicFilters } from "./model";

export type TopicsTab = "open" | "settled" | "watches";

interface TopicsViewState {
  tab: TopicsTab;
  query: string;
  filters: TopicFilters;
  setTab(tab: TopicsTab): void;
  setQuery(query: string): void;
  setFilters(change: Partial<TopicFilters>): void;
  clear(): void;
}

/** Where the user is in the list. A jump to a discussion can close the screen; this stays. */
export const useTopicsView = create<TopicsViewState>()((set) => ({
  tab: "open",
  query: "",
  filters: NO_FILTERS,
  setTab: (tab) => set({ tab }),
  setQuery: (query) => set({ query }),
  setFilters: (change) => set(({ filters }) => ({ filters: { ...filters, ...change } })),
  clear: () => set({ query: "", filters: NO_FILTERS }),
}));

const DraftsSchema = z.strictObject({ drafts: z.record(z.string(), z.string()) });
const MAX_DRAFTS = 100;

/** Replies the user has not sent, by topic. They outlive the screen and an app reload. */
export const useTopicDrafts = create<{
  drafts: Record<string, string>;
  setDraft(topicId: string, text: string): void;
}>()(
  persist(
    (set) => ({
      drafts: {},
      setDraft: (topicId, text) =>
        set(({ drafts }) => {
          const { [topicId]: _previous, ...others } = drafts;
          if (!text) return { drafts: others };
          // Re-inserted last, so the oldest are dropped first.
          const kept = Object.entries(others).slice(1 - MAX_DRAFTS);
          return { drafts: { ...Object.fromEntries(kept), [topicId]: text } };
        }),
    }),
    {
      name: "topic-drafts",
      storage: createValidatedPersistStorage(AsyncStorage, DraftsSchema),
      partialize: ({ drafts }) => ({ drafts }),
      version: 1,
    },
  ),
);
