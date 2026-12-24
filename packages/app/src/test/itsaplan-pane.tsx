import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NavigationContext } from "expo-router/react-navigation";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { ItsaplanScreen } from "@/screens/itsaplan-screen";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import type { HostProfile } from "@/types/host-connection";

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const PANE_STYLE = { display: "flex", width: 900, height: 600 } as const;

export function makeItsaplanHost(label: string): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId: "srv-itsaplan",
    label,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    browserEditorUrl: "http://tracker-host:8765",
    createdAt: now,
    updatedAt: now,
  };
}

export function setHosts(hosts: HostProfile[]): void {
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
  };
  act(() => runtime.setHostsAndSync(hosts));
}

let root: Root | null = null;
let container: HTMLElement | null = null;

/** The stack around the screen: `covered` means another screen is on top of it. */
let covered = false;
const focusListeners = new Set<() => void>();
const navigation = {
  isFocused: () => !covered,
  addListener: (_type: string, listener: () => void) => {
    focusListeners.add(listener);
    return () => focusListeners.delete(listener);
  },
} as never;

export async function setCovered(next: boolean): Promise<void> {
  covered = next;
  await act(async () => {
    for (const listener of focusListeners) listener();
  });
}

function ViewportProviders({ children }: { children: ReactNode }) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={false}>
          <PortalProvider>{children}</PortalProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <NavigationContext.Provider value={navigation}>
      <QueryClientProvider client={new QueryClient()}>
        <I18nextProvider i18n={i18n}>
          <ViewportProviders>{children}</ViewportProviders>
        </I18nextProvider>
      </QueryClientProvider>
    </NavigationContext.Provider>
  );
}

/** Opens the itsaplan screen on top of the stack. */
export async function openPane(): Promise<void> {
  container = document.createElement("div");
  document.body.prepend(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <Providers>
        <div style={PANE_STYLE}>
          <ItsaplanScreen />
        </div>
      </Providers>,
    );
  });
}

export async function leavePane(): Promise<void> {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  covered = false;
}

export const spinner = () => container?.querySelector('[role="progressbar"]') ?? null;
export const retryButton = () =>
  container?.querySelector<HTMLElement>('[data-testid="itsaplan-retry"]') ?? null;
/** True when a click on Retry lands on it, not on the guest painted above the screen. */
export function retryIsClickable(): boolean {
  const button = retryButton();
  if (!button) return false;
  const { left, top, width, height } = button.getBoundingClientRect();
  return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}
