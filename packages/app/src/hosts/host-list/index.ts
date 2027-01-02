import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect } from "react";
import { useStore } from "zustand";
import { getHostRuntimeStore, useHostRegistryLoaded } from "@/runtime/host-runtime";
import { connectListedHost } from "./internal/connect";
import { createWaitingHosts, type WaitingHost } from "./internal/waiting-hosts";

export { connectListedHost, type HostListRuntime } from "./internal/connect";
export { parseHostList, type HostList, type ListedHost } from "./internal/format";
export { ExportHostsSheet } from "./internal/export-hosts-sheet";
export type { WaitingHosts } from "./internal/waiting-hosts";

export const waitingHosts = createWaitingHosts({
  storage: AsyncStorage,
  connect: (host, signal) => connectListedHost(getHostRuntimeStore(), host, { signal }),
});

/** Keeps trying imported hosts that have not answered yet. Mount once at the app root. */
export function useWaitingHostRetries(): void {
  const registryLoaded = useHostRegistryLoaded();
  useEffect(() => (registryLoaded ? waitingHosts.start() : undefined), [registryLoaded]);
}

export function useWaitingHosts(): WaitingHost[] {
  return useStore(waitingHosts.store, (state) => state.hosts);
}
