import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent } from "@testing-library/react";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { LeftSidebar } from "@/components/left-sidebar";
import { SidebarModelProvider } from "@/components/sidebar/workspaces";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { AddHostProvider } from "@/hosts/add-host";
import { i18n } from "@/i18n/i18next";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { WindowChromeProvider } from "@/utils/desktop-window";

const INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: true,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: true,
};
const ROOT_STYLE = { flex: 1 } as const;
const SIDEBAR_STYLE = { width: 320, height: 600 } as const;

function AppProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreActionsProvider>
          <ToastProvider>
            <PortalProvider>{children}</PortalProvider>
          </ToastProvider>
        </CoreActionsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

function ShellProviders({ children }: { children: ReactNode }) {
  return (
    <ViewportProvider>
      <WindowChromeProvider>
        <ShellLayoutProvider intent={INTENT} reconcileOverlayStore={false}>
          <MobilePanelsProvider>{children}</MobilePanelsProvider>
        </ShellLayoutProvider>
      </WindowChromeProvider>
    </ViewportProvider>
  );
}

function Sidebar() {
  return (
    <SidebarModelProvider active keyboardNavigationActive={false}>
      <View style={SIDEBAR_STYLE}>
        <LeftSidebar active />
      </View>
    </SidebarModelProvider>
  );
}

function SidebarHarness({ queryClient }: { queryClient: QueryClient }) {
  return (
    <GestureHandlerRootView style={ROOT_STYLE}>
      <AddHostProvider>
        <SidebarCalloutProvider>
          <AppProviders queryClient={queryClient}>
            <ShellProviders>
              <Sidebar />
            </ShellProviders>
          </AppProviders>
        </SidebarCalloutProvider>
      </AddHostProvider>
    </GestureHandlerRootView>
  );
}

function byTestId(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

/** Upstream's entry keeps one test id wherever it sits: the icon line, its overflow, More. */
function expectNoUpstreamEntry(): void {
  expect(byTestId("sidebar-usage-icon")).toBeNull();
}

// Mounts the whole sidebar rather than the bar that holds the button today: upstream has replaced
// the phone's bar once, and the button went with it.
describe("the sidebar's Plan usage button", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function mountAt(width: number, height: number) {
    await page.viewport(width, height);
    await expect.poll(() => Dimensions.get("window").width, { timeout: 5_000 }).toBe(width);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<SidebarHarness queryClient={queryClient} />));
  }

  it("keeps Plan usage between Settings and More on phones, without desktop Fleet stats", async () => {
    await mountAt(390, 844);
    expect(byTestId("sidebar-fleet-stats")).toBeNull();
    const ids = ["sidebar-search", "sidebar-settings", "sidebar-provider-usage", "sidebar-more"];
    const buttons = byTestId("sidebar-floating-bar")!.querySelectorAll<HTMLElement>(
      ids.map((id) => `[data-testid="${id}"]`).join(","),
    );
    expect(Array.from(buttons, (button) => button.dataset.testid)).toEqual(ids);
  });

  function expectOrder(ids: string[]) {
    const buttons = ids.map((id) => byTestId(`sidebar-${id}`)!.getBoundingClientRect());
    for (const [i, button] of buttons.entries()) {
      expect(button.width).toBeGreaterThan(0);
      if (i > 0) expect(button.left).toBeGreaterThan(buttons[i - 1]!.left);
    }
  }

  // Vitest stubs the phone's bottom sheet, so the button's own state says whether it opened.
  it.each([
    { screen: "a phone", width: 390, height: 844 },
    { screen: "a wide screen", width: 1280, height: 800 },
  ])("opens on $screen, without upstream's Usage beside it", async ({ width, height }) => {
    await mountAt(width, height);
    expectNoUpstreamEntry();
    const button = byTestId("sidebar-provider-usage");
    expect(button?.getAttribute("aria-label")).toBe("Plan usage");
    fireEvent.click(button!);
    expect(button?.getAttribute("aria-expanded")).toBe("true");
  });

  it("ends the desktop action group with Fleet stats then Plan usage", async () => {
    vi.stubGlobal("paseoDesktop", { platform: "darwin", events: { on: () => () => {} } });
    await mountAt(1280, 860);
    expectOrder([
      "add-project",
      "hosts-trigger",
      "archived",
      "plugins",
      "fleet-stats",
      "provider-usage",
      "settings",
    ]);
  });
});
