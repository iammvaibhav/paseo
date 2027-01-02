import { act } from "react";
import { PortalProvider } from "@gorhom/portal";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-context";
import { createRegistriesRoot } from "@/core-actions/testing";
import type { DiffDocumentProps } from "@/git/diff-document";
import { createDiffPalette } from "@/git/diff-document/palette";
import { DiffSurface } from "@/git/diff-document/surface.web";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { darkMonoGlassTheme } from "@/styles/theme";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const LINE_COUNT = 851;
// The glass theme clears the diff background, so only the canvas itself can erase old rows.
const GLASS_PALETTE = createDiffPalette(darkMonoGlassTheme);
const HEADER_TYPOGRAPHY = { family: "sans-serif", size: 14, statSize: 12 };
const NO_COLLAPSED_FILES: ReadonlySet<string> = new Set();
const FONT = { codeFontSize: 12, monoFontFamily: "monospace" };
const noop = () => {};
const MODE = { kind: "commit" as const };
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const SILENT_TOASTS: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };

const FILES: ParsedDiffFile[] = [
  {
    path: "scripts/check.py",
    isNew: true,
    isDeleted: false,
    additions: LINE_COUNT,
    deletions: 0,
    hunks: [
      {
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: LINE_COUNT,
        lines: [
          { type: "header", content: `@@ -0,0 +1,${LINE_COUNT} @@` },
          ...Array.from({ length: LINE_COUNT }, (_, index) => ({
            type: "add" as const,
            content:
              index % 5 === 0
                ? `    print(f"row ${index} ${"desired running pending ".repeat(12)}")`
                : `${" ".repeat((index % 4) * 4)}value_${index} = ${index}`,
          })),
        ],
      },
    ],
  },
];

let root: ReturnType<typeof createRegistriesRoot>;
let container: HTMLDivElement;
let model: ReturnType<typeof createTestWorkspaceScreenModel>;

beforeEach(() => {
  container = document.createElement("div");
  container.style.cssText = "width: 700px; height: 500px; display: flex; flex-direction: column;";
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
  model = createTestWorkspaceScreenModel(workspaceRef("server", "workspace"));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(displayPreferences: DiffDocumentProps["displayPreferences"]) {
  const client = new QueryClient();
  act(() =>
    root.render(
      <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
        <ViewportProvider>
          <QueryClientProvider client={client}>
            <ToastApiProvider api={SILENT_TOASTS}>
              <PortalProvider>
                <WorkspaceScreenModelProvider model={model}>
                  <DiffSurface
                    files={FILES}
                    palette={GLASS_PALETTE}
                    headerTypography={HEADER_TYPOGRAPHY}
                    collapsedFilePaths={NO_COLLAPSED_FILES}
                    selectedPath={null}
                    onToggleFile={noop}
                    onSelectPath={noop}
                    mode={MODE}
                    displayPreferences={displayPreferences}
                  />
                </WorkspaceScreenModelProvider>
              </PortalProvider>
            </ToastApiProvider>
          </QueryClientProvider>
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>,
    ),
  );
}

async function settle() {
  await act(async () => {
    for (let frame = 0; frame < 3; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
}

function scroller() {
  return container.querySelector<HTMLDivElement>('[data-testid="git-diff-scroll"]')!;
}

async function scrollTo(top: number) {
  act(() => {
    scroller().scrollTop = top;
    scroller().dispatchEvent(new Event("scroll"));
  });
  await settle();
}

/** The canvas rows the viewport shows, as raw pixels. */
function visiblePixels() {
  const canvas = container.querySelector<HTMLCanvasElement>('[data-testid="git-diff-canvas"]')!;
  const ratio = window.devicePixelRatio || 1;
  const top = Math.round((scroller().scrollTop - Number.parseFloat(canvas.style.top)) * ratio);
  const height = Math.round(scroller().clientHeight * ratio);
  return canvas.getContext("2d")!.getImageData(0, top, canvas.width, height).data;
}

function inkedPixels(pixels: Uint8ClampedArray) {
  let count = 0;
  // Row fills are at most 15% opaque; only glyph pixels are more opaque than that.
  for (let index = 3; index < pixels.length; index += 4) if (pixels[index]! > 128) count += 1;
  return count;
}

it.each([
  { ...FONT, layout: "unified" as const, wrapLines: true },
  { ...FONT, layout: "unified" as const, wrapLines: false },
  { ...FONT, layout: "split" as const, wrapLines: true },
])(
  "scrolling a glass-themed diff leaves no earlier rows behind ($layout, wrap $wrapLines)",
  async (display) => {
    render(display);
    await expect.poll(() => scroller().scrollHeight).toBeGreaterThan(10_000);
    await settle();
    const stops = Array.from({ length: 16 }, (_, index) => index * 200);
    // Steps smaller than the canvas window: a recenter reuses the pixels already painted.
    const stepped: number[] = [];
    for (const top of [...stops, ...stops.toReversed()]) {
      await scrollTo(top);
      stepped.push(inkedPixels(visiblePixels()));
    }
    // Jumps past the canvas window: every arrival paints from scratch.
    const jumped: number[] = [];
    for (const top of stops) {
      await scrollTo(9_000);
      await scrollTo(top);
      jumped.push(inkedPixels(visiblePixels()));
    }

    const expected = [...jumped, ...jumped.toReversed()];
    expect(Math.min(...jumped)).toBeGreaterThan(0);
    expect(Math.max(...stepped.map((ink, index) => ink / expected[index]!))).toBeLessThan(1.1);
  },
);
