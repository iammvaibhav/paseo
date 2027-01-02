import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  leavePane,
  makeItsaplanHost,
  openPane,
  retryButton,
  retryIsClickable,
  setHosts,
  spinner,
} from "@/test/itsaplan-pane";

vi.mock("expo-router", async (importActual) => ({
  ...(await importActual<typeof import("expo-router")>()),
  useLocalSearchParams: () => ({}),
}));
vi.mock("@/components/headers/menu-header", () => ({ MenuHeader: () => null }));

const frame = () => document.querySelector('iframe[data-testid="itsaplan-embed"]');
const frameLoads = () => act(async () => frame()?.dispatchEvent(new Event("load")));

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => new Response(null));
  setHosts([makeItsaplanHost("Tracker")]);
});

afterEach(async () => {
  await leavePane();
  vi.unstubAllGlobals();
});

describe("itsaplan pane in a browser", () => {
  it("keeps the page when the host list changes under it", async () => {
    await openPane();
    await frameLoads();
    expect(spinner()).toBeNull();

    setHosts([makeItsaplanHost("Tracker, renamed")]);

    expect(spinner()).toBeNull();
  });

  // Chromium fires `load` on an iframe for its own error page too.
  it("keeps offering a retry when the frame reports a refused address as loaded", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    await openPane();
    const failedFrame = frame();
    await frameLoads();
    expect(spinner()).toBeNull();
    expect(retryIsClickable()).toBe(true);

    vi.stubGlobal("fetch", async () => new Response(null));
    await act(async () => retryButton()?.click());
    expect(frame()).not.toBe(failedFrame);
    await frameLoads();
    expect(spinner()).toBeNull();
    expect(retryButton()).toBeNull();
  });
});
