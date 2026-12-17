import { afterEach, describe, expect, it } from "vitest";
import {
  buildPageDocument,
  buildPageKitTheme,
  parsePageFrameMessage,
  type PageState,
} from "@getpaseo/protocol/page/kit";
import { PAGE_PREVIEW_THEMES } from "@getpaseo/protocol/page/theme";

interface Position {
  probe: "position";
  scrollY: number;
  innerTop: number;
  tab: string;
  filter: string;
  detailsOpen: boolean;
  user: unknown;
}

const theme = buildPageKitTheme(PAGE_PREVIEW_THEMES.dark);
const mountedFrames: HTMLIFrameElement[] = [];

// A page that builds its content after load, the way a page that renders from a CDN does,
// and answers "act" (drive it like a reader) and "report" (where is everything).
const PAGE = `<style>
  #inner { height: 100px; overflow: auto; border: 1px solid gray; }
  .row { height: 24px; }
  .tall { height: 3000px; }
</style>
<div role="tablist">
  <button role="tab" id="t-findings" aria-selected="true">Findings</button>
  <button role="tab" id="t-bench" aria-selected="false">Bench</button>
</div>
<input id="filter">
<details id="more"><summary>More</summary><p>Notes</p></details>
<div id="mount"></div>
<script>
  var tabs = document.querySelectorAll("[role=tab]");
  for (var i = 0; i < tabs.length; i++) tabs[i].addEventListener("click", function(event){
    for (var j = 0; j < tabs.length; j++) tabs[j].setAttribute("aria-selected", String(tabs[j] === event.currentTarget));
  });
  setTimeout(function(){
    var rows = "";
    for (var i = 0; i < 40; i++) rows += '<div class="row">row ' + i + '</div>';
    document.getElementById("mount").innerHTML = '<div id="inner">' + rows + '</div><div class="tall"></div>';
  }, 300);
  function position(){
    var inner = document.getElementById("inner");
    var selected = document.querySelector("[role=tab][aria-selected=true]");
    parent.postMessage({
      probe: "position",
      scrollY: Math.round(window.scrollY),
      innerTop: inner ? Math.round(inner.scrollTop) : -1,
      tab: selected ? selected.id : "",
      filter: document.getElementById("filter").value,
      detailsOpen: document.getElementById("more").open,
      user: paseo.state.get("note") || null
    }, "*");
  }
  addEventListener("message", function(event){
    if (event.data === "act") {
      document.getElementById("t-bench").click();
      var filter = document.getElementById("filter");
      filter.value = "service-2";
      filter.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("more").open = true;
      document.getElementById("inner").scrollTop = 150;
      window.scrollTo(0, 700);
      paseo.state.set("note", "kept");
    }
    // What Chromium (Electron) does to a frame under display: none: the viewport goes to 0.
    if (event.data === "reset") window.scrollTo(0, 0);
    if (event.data === "report") position();
  });
</script>`;

function mount(state: PageState | null): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  // The sandbox page-frame.web.tsx gives HTML pages.
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.style.width = "480px";
  frame.style.height = "300px";
  frame.srcdoc = buildPageDocument({ html: PAGE, theme, bridge: "iframe", state });
  document.body.append(frame);
  mountedFrames.push(frame);
  return frame;
}

function messages(frame: HTMLIFrameElement, onMessage: (data: unknown) => void): () => void {
  function receive(event: MessageEvent): void {
    if (event.source === frame.contentWindow) onMessage(event.data);
  }
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}

async function waitFor<T>(read: () => T | null | undefined, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function readPosition(
  frame: HTMLIFrameElement,
  want: (position: Position) => boolean,
): Promise<Position> {
  let latest: Position | null = null;
  const stop = messages(frame, (data) => {
    if ((data as { probe?: string } | null)?.probe === "position") latest = data as Position;
  });
  try {
    return await waitFor(() => {
      frame.contentWindow?.postMessage("report", "*");
      const current = latest as Position | null;
      return current && want(current) ? current : null;
    });
  } finally {
    stop();
  }
}

afterEach(() => {
  for (const frame of mountedFrames.splice(0)) frame.remove();
});

describe("a page frame that mounts again", () => {
  it("restores scroll, inner scroll, selected tab, field, details and page state", async () => {
    const first = mount(null);
    let reported: PageState | null = null;
    const stop = messages(first, (data) => {
      const message = parsePageFrameMessage(data);
      if (message?.type === "state") reported = message.state;
    });
    await readPosition(first, (p) => p.innerTop === 0 && p.scrollY === 0);
    first.contentWindow?.postMessage("act", "*");
    const state = await waitFor(() => {
      const current = reported as PageState | null;
      const scroll = current?.scroll as Record<string, number[]> | undefined;
      return current && scroll?.doc?.[1] === 700 && Object.keys(scroll).length === 2
        ? current
        : null;
    });
    stop();
    first.remove();

    // A fresh document from the same html and the stored state, as after an eviction.
    const second = mount(JSON.parse(JSON.stringify(state)) as PageState);
    const restored = await readPosition(
      second,
      (p) => p.scrollY === 700 && p.innerTop === 150 && p.tab === "t-bench",
    );
    expect(restored).toMatchObject({
      scrollY: 700,
      innerTop: 150,
      tab: "t-bench",
      filter: "service-2",
      detailsOpen: true,
      user: "kept",
    });
  });

  it("puts the viewport scroll back when a hidden frame is shown again", async () => {
    const frame = mount(null);
    await readPosition(frame, (p) => p.innerTop === 0);
    frame.contentWindow?.postMessage("act", "*");
    await readPosition(frame, (p) => p.scrollY === 700);
    // Electron's Chromium resets the viewport of a frame whose ancestor is display: none, and
    // reports it as a scroll event once the frame is shown. The host tells the page about the
    // hide and the show (see page-frame.web.tsx).
    const hidden = { source: "paseo-page-host", type: "visibility", visible: false };
    frame.contentWindow?.postMessage(hidden, "*");
    await new Promise((resolve) => setTimeout(resolve, 100));
    frame.contentWindow?.postMessage("reset", "*");
    await readPosition(frame, (p) => p.scrollY === 0);
    frame.contentWindow?.postMessage({ ...hidden, visible: true }, "*");
    const shown = await readPosition(frame, (p) => p.scrollY === 700);
    expect(shown).toMatchObject({ scrollY: 700, innerTop: 150, tab: "t-bench" });
  });

  it("leaves a page with no stored state at the top", async () => {
    const frame = mount(null);
    const fresh = await readPosition(frame, (p) => p.innerTop === 0);
    expect(fresh).toMatchObject({ scrollY: 0, tab: "t-findings", filter: "", detailsOpen: false });
  });
});
