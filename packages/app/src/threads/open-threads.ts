import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import {
  DocThreadSubjectSchema,
  type DocThreadSubject,
} from "@getpaseo/protocol/doc-threads/types";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { useThreadDrafts } from "./drafts";

const NewThreadSchema = z.strictObject({
  subject: DocThreadSubjectSchema,
  anchor: z.strictObject({
    quote: z.string(),
    before: z.string().optional(),
    after: z.string().optional(),
  }),
});
/** `key` names the box for as long as it is open, also when its new thread gets started. */
const OpenBoxSchema = z.discriminatedUnion("kind", [
  z.strictObject({ key: z.string(), kind: z.literal("thread"), threadId: z.string() }),
  z.strictObject({
    key: z.string(),
    kind: z.literal("new"),
    thread: NewThreadSchema,
    /** The first message, on its way to the host. */
    sent: z.string().optional(),
    /** Put away with something written in it: the text keeps a mark. */
    isMinimised: z.boolean().optional(),
  }),
]);
const PersistedSchema = z.strictObject({ chats: z.record(z.string(), z.array(OpenBoxSchema)) });

/** A thread on the chat as a whole, started from the message field. */
export function newChatThread(body: string): NewThread {
  return { subject: { kind: "chat", itemId: "" }, anchor: { quote: body.slice(0, 200) } };
}

export function isOnWholeChat({ subject }: { subject?: DocThreadSubject }): boolean {
  return subject?.kind === "chat";
}

export type NewThread = z.infer<typeof NewThreadSchema>;
export type OpenBox = z.infer<typeof OpenBoxSchema>;

const MAX_CHATS = 100;
const NO_BOXES: readonly OpenBox[] = [];

/** The boxes the user has open in each chat. They are open again after a restart. */
export const useOpenBoxes = create<{
  chats: Record<string, OpenBox[]>;
  change(chat: string, next: (boxes: readonly OpenBox[]) => readonly OpenBox[]): void;
}>()(
  persist(
    (set) => ({
      chats: {},
      change: (chat, next) =>
        set((state) => {
          const { [chat]: current = [], ...others } = state.chats;
          const boxes = next(current);
          if (boxes === current) return state;
          if (boxes.length === 0) return { chats: others };
          const kept = Object.entries(others).slice(1 - MAX_CHATS);
          return { chats: { ...Object.fromEntries(kept), [chat]: [...boxes] } };
        }),
    }),
    {
      name: "open-threads",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedSchema),
      partialize: ({ chats }) => ({ chats }),
      version: 1,
    },
  ),
);

export function readBoxes(chat: string): readonly OpenBox[] {
  return useOpenBoxes.getState().chats[chat] ?? NO_BOXES;
}

const STORED = [useOpenBoxes, useThreadDrafts];

/** Whether what was open and typed before a restart is there. A field takes its text only once. */
export function useBoxesLoaded(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const stops = STORED.map((store) => store.persist.onFinishHydration(listener));
      return () => stops.forEach((stop) => stop());
    },
    () => STORED.every((store) => store.persist.hasHydrated()),
    () => false,
  );
}

/** Empty until the boxes are loaded. */
export function useChatBoxes(chat: string): readonly OpenBox[] {
  const isLoaded = useBoxesLoaded();
  const boxes = useOpenBoxes((state) => state.chats[chat] ?? NO_BOXES);
  return isLoaded ? boxes : NO_BOXES;
}

/** Whether the box is about this thread, or is the new one with this key. */
export function isBoxOf(box: OpenBox, id: string): boolean {
  return box.key === id || (box.kind === "thread" && box.threadId === id);
}
