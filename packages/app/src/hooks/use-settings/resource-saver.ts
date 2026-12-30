import { queryClient } from "@/data/query-client";
import { APP_SETTINGS_QUERY_KEY, type AppSettings, type KeyValueStorage } from "./storage";

/** Read at scheduling and eviction boundaries, including for already connected hosts. */
export function isResourceSaverEnabled(): boolean {
  return queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY)?.resourceSaver === true;
}

// Separate from resettable preferences: resetting settings should not bring back a tip.
const TIP_KEY = "@paseo:resource-saver-suggested";

export async function claimResourceSaverTip(
  storage: KeyValueStorage,
  totalMemory: number | null,
): Promise<boolean> {
  if (!totalMemory || totalMemory > 2 * 1024 ** 3) return false;
  if (await storage.getItem(TIP_KEY)) return false;
  await storage.setItem(TIP_KEY, "1");
  return true;
}
