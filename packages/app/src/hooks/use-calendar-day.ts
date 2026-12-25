import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function startOfToday(): number {
  return new Date().setHours(0, 0, 0, 0);
}

function wakeAtMidnight(): void {
  const midnight = new Date().setHours(24, 0, 1, 0);
  timer = setTimeout(() => {
    wakeAtMidnight();
    for (const listener of listeners) listener();
  }, midnight - Date.now());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) wakeAtMidnight();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) clearTimeout(timer);
  };
}

/** The start of the current day. Labels such as "22:11" change to "Friday 22:11" after it ends. */
export function useCalendarDay(): number {
  return useSyncExternalStore(subscribe, startOfToday, startOfToday);
}
