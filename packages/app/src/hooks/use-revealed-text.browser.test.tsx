import React, { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StreamedText } from "@/plugins/react-native/streamed-text";
import { ResourceSaverContext } from "./use-resource-saver";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function renderStreamedText(text: string, phase: "streaming" | "complete") {
  root.render(<StreamedText text={text} phase={phase} />);
}

function flushCompletedTextAndAssert(text: string) {
  flushSync(() => renderStreamedText(text, "complete"));
  expect(host.textContent).toBe(text);
}

describe("useRevealedText", () => {
  it("snaps to the arriving chunk when Resource Saver interrupts a paced reveal", () => {
    const full = `Hello ${"world ".repeat(80)}done.`;
    const render = (text: string, saver: boolean) =>
      act(() =>
        root.render(
          <ResourceSaverContext.Provider value={saver}>
            <StreamedText text={text} phase="streaming" />
          </ResourceSaverContext.Provider>,
        ),
      );
    render("Hello ", false);
    render(full, false);
    expect(host.textContent).not.toBe(full);
    render(full, true);
    expect(host.textContent).toBe(full);
    render(full + " More", true);
    expect(host.textContent).toBe(full + " More");
    render(full + " More", false);
    expect(host.textContent).toBe(full + " More");
  });

  it("paints completed text in a single commit without a truncated streaming frame", () => {
    const full = `Hello ${"world ".repeat(80)}done.`;
    act(() => renderStreamedText("Hello ", "streaming"));
    act(() => renderStreamedText(full, "streaming"));

    // Flush the synchronous commit before passive effects run: the DOM must already contain full text.
    act(() => flushCompletedTextAndAssert(full));
    expect(host.textContent).toBe(full);
  });
});
