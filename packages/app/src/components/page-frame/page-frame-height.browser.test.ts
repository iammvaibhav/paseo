import { afterEach, describe, expect, it } from "vitest";
import {
  buildPageDocument,
  buildPageKitTheme,
  parsePageFrameMessage,
} from "@getpaseo/protocol/page/kit";
import { PAGE_PREVIEW_THEMES } from "@getpaseo/protocol/page/theme";
import { resolvePageFrameHeight } from "./types";

interface Fit {
  probe: "fit";
  frame: number;
  scrolled: number;
  open: boolean;
}

interface InlinePage {
  frame: HTMLIFrameElement;
  isLimited: () => boolean;
  /** Runs a probe in the page: how tall its frame is and how far it can scroll in it. */
  fit: () => Promise<Fit>;
}

const theme = buildPageKitTheme(PAGE_PREVIEW_THEMES.dark);
const cleanups: (() => void)[] = [];

const PROBE = `<script>
  addEventListener("message", function(event){
    if (event.data === "toggle") document.querySelector("details").open = !document.querySelector("details").open;
    if (event.data !== "fit") return;
    var root = document.documentElement, details = document.querySelector("details");
    root.scrollTop = 1e6;
    parent.postMessage({ probe: "fit", frame: innerHeight, scrolled: root.scrollTop, open: Boolean(details && details.open) }, "*");
    root.scrollTop = 0;
  });
</script>`;

/** An iframe that takes the height its page reports, as PageFrame does. */
function mountInline(html: string): InlinePage {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.style.cssText = "display:block;border:0;width:480px;height:160px";
  const source = { kind: "html" as const, html };
  const heights: number[] = [];
  let limited = false;
  let resolveFit: ((fit: Fit) => void) | null = null;
  function receive(event: MessageEvent): void {
    if (event.source !== frame.contentWindow) return;
    if ((event.data as { probe?: string } | null)?.probe === "fit") {
      resolveFit?.(event.data as Fit);
      return;
    }
    const message = parsePageFrameMessage(event.data);
    if (message?.type !== "height") return;
    heights.push(message.height);
    limited = message.limited;
    const height = resolvePageFrameHeight({ source, fill: false, contentHeight: message.height });
    frame.style.height = `${height}px`;
  }
  window.addEventListener("message", receive);
  cleanups.push(() => {
    window.removeEventListener("message", receive);
    frame.remove();
  });
  frame.srcdoc = buildPageDocument({ html: PROBE + html, theme, bridge: "iframe" });
  document.body.append(frame);
  return {
    frame,
    isLimited: () => limited,
    fit: async () => {
      // A page answers once its scripts have run, which is before its first report.
      await expect.poll(() => heights.length).toBeGreaterThan(0);
      return new Promise((resolve) => {
        resolveFit = resolve;
        frame.contentWindow?.postMessage("fit", "*");
      });
    },
  };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("an inline page's frame", () => {
  it("shows the margin of the last element and follows <details> both ways", async () => {
    const page = mountInline(
      `<details><summary>More</summary><div style="height:900px">Notes</div></details><div style="height:300px"></div><p style="margin:0 0 37px">End</p>`,
    );
    const closed = (await page.fit()).frame;
    expect(closed).toBeGreaterThan(337);
    expect((await page.fit()).scrolled).toBe(0);

    page.frame.contentWindow?.postMessage("toggle", "*");
    await expect.poll(async () => (await page.fit()).frame).toBe(closed + 900);
    expect(await page.fit()).toMatchObject({ scrolled: 0, open: true });

    page.frame.contentWindow?.postMessage("toggle", "*");
    await expect.poll(async () => (await page.fit()).frame).toBe(closed);
  });

  it("fits a page of 100vh sections, whether its styles load with it or later", async () => {
    const page = mountInline(
      `<style>body{min-height:100vh}.hero{height:100vh}</style><div class="hero">Hero</div><div id="late"></div><div style="height:200px">Below</div>
      <script>setTimeout(function(){ document.getElementById("late").style.height = "50vh"; }, 200);</script>`,
    );
    // 640 px stand in for the window: 640 + 320 + 200.
    await expect.poll(async () => (await page.fit()).frame).toBe(1160);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await page.fit()).toMatchObject({ frame: 1160, scrolled: 0 });
  });

  it("stops a page that grows with its window, and lets it scroll", async () => {
    const page = mountInline(
      `<div id="grow"></div><div style="height:50px">Below</div>
      <script>function fit(){ document.getElementById("grow").style.height = innerHeight + 40 + "px"; } addEventListener("resize", fit); fit();</script>`,
    );
    await expect.poll(() => page.isLimited(), { timeout: 12_000 }).toBe(true);
    await expect.poll(async () => (await page.fit()).frame).toBe(640);
    await expect.poll(async () => (await page.fit()).scrolled).toBe(90);
  }, 20_000);

  it("does not stop a page that builds itself in quick steps", async () => {
    const page = mountInline(
      `<div id="list"></div>
      <script>var added = 0, timer = setInterval(function(){
        var row = document.createElement("div");
        row.style.height = "40px";
        document.getElementById("list").append(row);
        if (++added === 50) clearInterval(timer);
      }, 60);</script>`,
    );
    await expect.poll(async () => (await page.fit()).frame, { timeout: 12_000 }).toBe(2000);
    expect(page.isLimited()).toBe(false);
  }, 20_000);
});
