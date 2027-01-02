import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UrlFrame } from "./index.web";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const fallback = <p>Did not load</p>;
const isReady = (message: unknown) => message === "here";

function show(props?: { url?: string }) {
  return (
    <UrlFrame
      url={props?.url ?? "https://boards.invalid/1"}
      title="Board"
      isReady={isReady}
      fallback={fallback}
    />
  );
}

const frame = () => screen.getByTitle<HTMLIFrameElement>("Board");
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const say = (data: unknown, source: Window | null) =>
  act(() => void window.dispatchEvent(new MessageEvent("message", { data, source })));

it("shows the fallback in place of a page that loaded and said nothing", () => {
  render(show());
  act(() => void frame().dispatchEvent(new Event("load")));
  wait(3_900);
  expect(screen.queryByText("Did not load")).toBeNull();
  wait(200);
  expect(screen.getByText("Did not load")).toBeTruthy();
  expect(getComputedStyle(frame()).visibility).toBe("hidden");
});

it("shows the fallback when the page never loads", () => {
  render(show());
  wait(20_100);
  expect(screen.getByText("Did not load")).toBeTruthy();
});

it("leaves a page alone that said it is there, and listens to that page only", () => {
  render(show());
  say("here", window);
  act(() => void frame().dispatchEvent(new Event("load")));
  wait(4_100);
  expect(screen.getByText("Did not load")).toBeTruthy();
  // Late, but there after all.
  say("here", frame().contentWindow);
  expect(screen.queryByText("Did not load")).toBeNull();
  expect(getComputedStyle(frame()).visibility).toBe("visible");
  wait(60_000);
  expect(screen.queryByText("Did not load")).toBeNull();
});

it("waits anew for another page", () => {
  const { rerender } = render(show());
  say("here", frame().contentWindow);
  rerender(show({ url: "https://boards.invalid/2" }));
  wait(20_100);
  expect(screen.getByText("Did not load")).toBeTruthy();
});
