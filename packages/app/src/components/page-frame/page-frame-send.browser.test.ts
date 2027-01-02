import { afterEach, describe, expect, it } from "vitest";
import { page as browserPage } from "vitest/browser";
import {
  buildPageDocument,
  buildPageKitTheme,
  PAGE_HOST_SOURCE,
  parsePageFrameMessage,
  type PageSending,
  type PageSendMessage,
} from "@getpaseo/protocol/page/kit";
import { PAGE_PREVIEW_THEMES } from "@getpaseo/protocol/page/theme";

const theme = buildPageKitTheme(PAGE_PREVIEW_THEMES.dark);
const cleanups: Array<() => void> = [];

// Sends while it loads, when its field changes, and on a press of the button, twice each time.
const PAGE = `<input id="answer" value=""><button id="go">Send</button>
<script>
  window.results = [];
  function send(how){ return paseo.send({ how: how }, { label: how }).then(function(r){ results.push([how, r]); }); }
  send("load");
  document.getElementById("answer").addEventListener("change", function(){ send("change"); });
  document.getElementById("go").addEventListener("click", function(){ send("click"); send("again"); });
  window.keyIsReadable = document.documentElement.outerHTML.indexOf("secret" + "-key") >= 0;
</script>`;

/**
 * A page whose scripts this test can read, unlike the app's: the frame is not sandboxed. The kit
 * is the same.
 */
async function mount(send: PageSending | undefined, state?: Record<string, unknown>) {
  const frame = document.createElement("iframe");
  frame.dataset.testid = `page-${cleanups.length}`;
  const sent: PageSendMessage[] = [];
  const receive = (event: MessageEvent) => {
    const message = parsePageFrameMessage(event.data);
    if (event.source === frame.contentWindow && message?.type === "send") sent.push(message);
  };
  window.addEventListener("message", receive);
  frame.srcdoc = buildPageDocument({ html: PAGE, theme, bridge: "iframe", send, state });
  const isLoaded = new Promise((resolve) => frame.addEventListener("load", resolve));
  document.body.append(frame);
  cleanups.push(() => {
    window.removeEventListener("message", receive);
    frame.remove();
  });
  await isLoaded;
  const page = frame.contentWindow as Window & {
    results: Array<[string, { ok: boolean; error?: string }]>;
    keyIsReadable: boolean;
  };
  const button = frame.contentDocument!.getElementById("go")!;
  const press = () =>
    browserPage
      .frameLocator(browserPage.getByTestId(frame.dataset.testid!))
      .getByRole("button")
      .click();
  return { page, sent, button, press };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("paseo.send", () => {
  it("sends once for a click, never by itself, and tells the page what became of it", async () => {
    const { page, sent, button, press } = await mount({ key: "secret-key" });
    await expect.poll(() => page.results.length).toBe(1);
    expect(page.results[0]).toEqual(["load", { ok: false, error: expect.any(String) }]);
    // A script's click is not the reader's.
    button.click();
    await expect.poll(() => page.results.length).toBe(3);
    expect(page.results.every(([, result]) => !result.ok)).toBe(true);
    expect(sent).toEqual([]);

    await press();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ key: "secret-key", data: '{"how":"click"}', label: "click" });
    expect(page.results.at(-1)).toEqual(["again", { ok: false, error: expect.any(String) }]);
    const result = { source: PAGE_HOST_SOURCE, type: "send-result", id: sent[0]!.id };
    page.postMessage({ ...result, ok: false, error: "archived" }, "*");
    await expect
      .poll(() => page.results.at(-1))
      .toEqual(["click", { ok: false, error: "archived" }]);
    expect(page.keyIsReadable).toBe(false);
  });

  it("does not send again when a page gets its fields back", async () => {
    const state = { forms: { "#answer": { v: "42" } }, sent: { count: 1 } };
    const { page, sent } = await mount({ key: "secret-key" }, state);
    await expect.poll(() => page.results.flat()).toContain("change");
    expect(page.results.every(([, result]) => !result.ok)).toBe(true);
    expect(sent).toEqual([]);
  });

  it("fails in a page that is not in a chat, and passes in the preview", async () => {
    const outside = await mount(undefined);
    await outside.press();
    await expect.poll(() => outside.page.results.length).toBe(3);
    expect(outside.page.results.every(([, result]) => !result.ok)).toBe(true);
    const preview = await mount("log");
    await expect.poll(() => preview.page.results).toEqual([["load", { ok: true }]]);
    expect([...outside.sent, ...preview.sent]).toEqual([]);
  });
});
