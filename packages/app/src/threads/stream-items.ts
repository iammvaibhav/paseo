import { createContext } from "react";
import type { StreamItem } from "@/types/stream";

/** The items of the chat around this component, read when a thread starts. Native only. */
export const StreamItemsContext = createContext<() => readonly StreamItem[]>(() => []);
