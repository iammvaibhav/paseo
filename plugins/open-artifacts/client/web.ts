import { Platform } from "react-native";

/** Calls `onChange` when the site says an artifact changed. Phones have no EventSource and poll. */
export function watchSite(origin: string, onChange: () => void): (() => void) | null {
  if (Platform.OS !== "web") return null;
  const events = new EventSource(`${origin}/paseo/events`);
  events.addEventListener("message", onChange);
  return () => events.close();
}
