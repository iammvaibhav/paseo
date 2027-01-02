import {
  buildEChartsTheme,
  ECHARTS_DEFAULT_PALETTE,
  pageCssVariables,
  pagePaletteFor,
  type PageThemeTokens,
} from "./theme.js";

/** `source` on messages a page posts to its host. */
export const PAGE_FRAME_SOURCE = "paseo-page";
/** `source` on messages a host posts to its page. */
export const PAGE_HOST_SOURCE = "paseo-page-host";

/** The pinned CDN builds `paseo.chart()` loads inside a page. */
export const PAGE_KIT_ECHARTS_URL =
  "https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js";
export const PAGE_KIT_FLINT_URL = "https://cdn.jsdelivr.net/npm/flint-chart@0.4.1/+esm";

/** What the kit needs to repaint a page: CSS variables plus the chart theme. */
export interface PageKitTheme {
  colorScheme: "dark" | "light";
  vars: Record<string, string>;
  chart: Record<string, unknown>;
  palette: readonly string[];
}

/**
 * What a page reports so a fresh load of it can pick up where the reader left off. Opaque to
 * hosts: they store the last report per page and hand it back to `buildPageDocument`.
 */
export type PageState = Record<string, unknown>;

export type PageFrameMessage =
  | { source: typeof PAGE_FRAME_SOURCE; type: "ready" }
  /**
   * The height the page needs. `limited` marks a page whose height followed its own frame
   * without end: the kit stopped it at this height, and the page scrolls inside.
   */
  | { source: typeof PAGE_FRAME_SOURCE; type: "height"; height: number; limited: boolean }
  | { source: typeof PAGE_FRAME_SOURCE; type: "open"; url: string }
  | { source: typeof PAGE_FRAME_SOURCE; type: "state"; state: PageState }
  /** The reader scrolls up over a page that has nothing to scroll. Iframes only. */
  | { source: typeof PAGE_FRAME_SOURCE; type: "scroll-up" }
  /** Escape pressed in the page and not handled by it. */
  | { source: typeof PAGE_FRAME_SOURCE; type: "escape" }
  /**
   * The reader finished selecting text, or null once nothing is selected. A WebView page tells
   * only when it is asked with a `start-thread` message.
   */
  | { source: typeof PAGE_FRAME_SOURCE; type: "selection"; selection: PageSelection | null }
  /** The shortcut that starts a thread was pressed in the page. */
  | { source: typeof PAGE_FRAME_SOURCE; type: "start-thread" }
  /** A trusted key press and its live selection travel together. The host chooses the prompt. */
  | {
      source: typeof PAGE_FRAME_SOURCE;
      type: "thread-key";
      key: string;
      letter: "e" | "p" | "d";
      selection: PageSelection;
    }
  /** A click or tap on the passage of these threads. */
  | { source: typeof PAGE_FRAME_SOURCE; type: "thread-press"; ids: string[]; byTouch: boolean }
  /** Where the passages of a `threads` message are. A passage that is not shown has none. */
  | { source: typeof PAGE_FRAME_SOURCE; type: "thread-places"; places: Record<string, PageRect> }
  /** `paseo.send`: the reader's input for the agent. The host answers with `send-result`. */
  | PageSendMessage;

export interface PageSendMessage {
  source: typeof PAGE_FRAME_SOURCE;
  type: "send";
  /** What the host put into the document it built. Another document in the frame does not have it. */
  key: string;
  id: string;
  /** What the page sent, as JSON. */
  data: string;
  /** One line that says it to a person. Empty when the page gave none. */
  label: string;
}

/** In pixels from the top left of the page's window. */
export interface PageRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A passage of the page, and the text around it to tell equal passages apart. */
export interface PageQuote {
  quote: string;
  before: string;
  after: string;
}

export interface PageSelection extends PageQuote {
  rects: PageRect[];
  /** Where the reader let go of the mouse. */
  pointer: { x: number; y: number } | null;
}

/** Asks for the selection: the reader chose "Start thread" in the menu of a WebView. */
export interface PageHostStartThreadMessage {
  source: typeof PAGE_HOST_SOURCE;
  type: "start-thread";
}

/** The passages with a thread: the page lights them up and reports where they are. */
export interface PageHostThreadsMessage {
  source: typeof PAGE_HOST_SOURCE;
  type: "threads";
  threads: Array<PageQuote & { id: string; isOpen: boolean }>;
  colors: { thread: string; open: string };
}

/** What became of a `send` message. `error` is a sentence for the reader. */
export interface PageHostSendResultMessage {
  source: typeof PAGE_HOST_SOURCE;
  type: "send-result";
  id: string;
  ok: boolean;
  error?: string;
}

export interface PageHostThemeMessage {
  source: typeof PAGE_HOST_SOURCE;
  type: "theme";
  theme: PageKitTheme;
}

/** The host tells a page when its frame loses or regains a layout box (hidden tab, row). */
export interface PageHostVisibilityMessage {
  source: typeof PAGE_HOST_SOURCE;
  type: "visibility";
  visible: boolean;
}

/** How the page talks to its host: `postMessage` to a parent frame, or the RN WebView bridge. */
export type PageBridge = "iframe" | "webview";

export function buildPageKitTheme(tokens: PageThemeTokens): PageKitTheme {
  return {
    colorScheme: tokens.colorScheme,
    vars: pageCssVariables(tokens),
    chart: buildEChartsTheme(tokens),
    palette: tokens.palette.length > 0 ? tokens.palette : pagePaletteFor(tokens.colorScheme),
  };
}

/**
 * What `paseo.send` does in a document: posts to a host that built it with this key, or prints to
 * the console (the preview). Without either the page is not in its chat, and sending fails.
 */
export type PageSending = { key: string } | "log";

/** The most JSON one `paseo.send` takes, and the longest label. */
export const PAGE_SEND_MAX_CHARS = 20_000;
export const PAGE_SEND_MAX_LABEL_CHARS = 200;

const MAX_QUOTE_CHARS = 20_000;
const MAX_CONTEXT_CHARS = 200;
const MAX_RECTS = 500;

function parseRect(value: unknown): PageRect | null {
  if (!value || typeof value !== "object") return null;
  const { left, top, right, bottom } = value as Record<string, unknown>;
  const edges = [left, top, right, bottom];
  if (!edges.every((edge) => typeof edge === "number" && Number.isFinite(edge))) return null;
  return { left, top, right, bottom } as PageRect;
}

function parseSelection(value: unknown): PageSelection | null {
  if (!value || typeof value !== "object") return null;
  const { quote, before, after, rects, pointer } = value as Record<string, unknown>;
  if (typeof quote !== "string" || !quote.trim() || quote.length > MAX_QUOTE_CHARS) return null;
  const context = (text: unknown) =>
    typeof text === "string" ? text.slice(0, MAX_CONTEXT_CHARS) : "";
  const parsed = Array.isArray(rects) ? rects.slice(0, MAX_RECTS).map(parseRect) : [];
  const at = pointer as { x?: unknown; y?: unknown } | null | undefined;
  return {
    quote,
    before: context(before),
    after: context(after),
    rects: parsed.filter((rect) => rect !== null),
    pointer: typeof at?.x === "number" && typeof at.y === "number" ? { x: at.x, y: at.y } : null,
  };
}

function parsePlaces(value: unknown): Record<string, PageRect> {
  const places: Record<string, PageRect> = {};
  if (!value || typeof value !== "object") return places;
  for (const [id, rect] of Object.entries(value)) {
    const parsed = parseRect(rect);
    if (parsed) places[id] = parsed;
  }
  return places;
}

/** Messages that are only their type. */
const SIGNALS = ["ready", "escape", "scroll-up", "start-thread"] as const;

function parseThreadKey(record: Record<string, unknown>): PageFrameMessage | null {
  const { key, letter } = record;
  const selection = parseSelection(record.selection);
  if (!selection || typeof key !== "string" || (letter !== "e" && letter !== "p" && letter !== "d"))
    return null;
  return { source: PAGE_FRAME_SOURCE, type: "thread-key", key, letter, selection };
}

function parseThreadPress({ byTouch, ids }: Record<string, unknown>): PageFrameMessage {
  return {
    source: PAGE_FRAME_SOURCE,
    type: "thread-press",
    ids: Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [],
    byTouch: byTouch === true,
  };
}

function parseSend({ key, id, data, label }: Record<string, unknown>): PageSendMessage | null {
  if (typeof key !== "string" || typeof id !== "string" || typeof data !== "string") return null;
  if (data.length > PAGE_SEND_MAX_CHARS) return null;
  return {
    source: PAGE_FRAME_SOURCE,
    type: "send",
    key,
    id,
    data,
    label: typeof label === "string" ? label : "",
  };
}

/** Narrows an untrusted `postMessage` payload from a page. */
export function parsePageFrameMessage(value: unknown): PageFrameMessage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.source !== PAGE_FRAME_SOURCE) return null;
  const signal = SIGNALS.find((type) => type === record.type);
  if (signal) return { source: PAGE_FRAME_SOURCE, type: signal };
  if (record.type === "selection") {
    const selection = parseSelection(record.selection);
    return { source: PAGE_FRAME_SOURCE, type: "selection", selection };
  }
  if (record.type === "thread-key") return parseThreadKey(record);
  if (record.type === "thread-press") return parseThreadPress(record);
  if (record.type === "send") return parseSend(record);
  if (record.type === "thread-places") {
    const places = parsePlaces(record.places);
    return { source: PAGE_FRAME_SOURCE, type: "thread-places", places };
  }
  if (record.type === "height" && typeof record.height === "number" && record.height >= 0) {
    return {
      source: PAGE_FRAME_SOURCE,
      type: "height",
      height: record.height,
      limited: record.limited === true,
    };
  }
  if (
    record.type === "state" &&
    record.state !== null &&
    typeof record.state === "object" &&
    !Array.isArray(record.state)
  ) {
    return { source: PAGE_FRAME_SOURCE, type: "state", state: record.state as PageState };
  }
  if (
    record.type === "open" &&
    typeof record.url === "string" &&
    /^https?:\/\//i.test(record.url)
  ) {
    return { source: PAGE_FRAME_SOURCE, type: "open", url: record.url };
  }
  return null;
}

const KIT_CSS = `
html,body{margin:0;padding:0;background:transparent}
*,*::before,*::after{box-sizing:border-box}
body{color:var(--paseo-fg);font-family:var(--paseo-font-ui);font-size:var(--paseo-font-size);line-height:1.5;-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
a{color:var(--paseo-accent);text-decoration:none}
a:hover{text-decoration:underline}
h1,h2,h3,h4{margin:0 0 .5em;line-height:1.25;font-weight:600}
h1{font-size:1.4em}h2{font-size:1.2em}h3{font-size:1.05em}h4{font-size:1em}
p{margin:0 0 .75em}
ul,ol{margin:0 0 .75em;padding-left:1.4em}
code,pre,kbd{font-family:var(--paseo-font-mono);font-size:.92em}
code{background:var(--paseo-surface-2);padding:.1em .35em;border-radius:4px}
pre{background:var(--paseo-surface-1);border:1px solid var(--paseo-border);border-radius:var(--paseo-radius);padding:12px;overflow:auto}
pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--paseo-border);vertical-align:top}
th{color:var(--paseo-muted);font-weight:500;font-size:.92em}
tbody tr:hover{background:var(--paseo-surface-1)}
hr{border:0;border-top:1px solid var(--paseo-border);margin:16px 0}
button,input,select,textarea{font:inherit;color:inherit}
button{background:var(--paseo-surface-2);border:1px solid var(--paseo-border);border-radius:6px;padding:4px 10px;cursor:pointer}
button:hover{background:var(--paseo-surface-3)}
button[aria-pressed=true],button.active{background:var(--paseo-surface-3);border-color:var(--paseo-muted)}
input,select,textarea{background:var(--paseo-surface-1);border:1px solid var(--paseo-border);border-radius:6px;padding:4px 8px}
::selection{background:color-mix(in srgb,var(--paseo-accent) 35%,transparent)}
.p-card{background:var(--paseo-surface-1);border:1px solid var(--paseo-border);border-radius:var(--paseo-radius);padding:16px}
.p-floating{background:var(--paseo-floating);border:1px solid var(--paseo-floating-border);border-radius:var(--paseo-radius)}
.p-muted{color:var(--paseo-muted)}
.p-faint{color:var(--paseo-faint)}
.p-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.p-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr))}
.p-stat{font-size:1.6em;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.2}
.p-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border-radius:999px;font-size:.85em;background:var(--paseo-surface-2);color:var(--paseo-muted)}
.p-badge.ok{color:var(--paseo-success)}
.p-badge.warn{color:var(--paseo-warning)}
.p-badge.bad{color:var(--paseo-danger)}
.p-chart{width:100%;height:320px}
`;

/**
 * What viewport heights resolve against in an inline page. Its frame is as tall as its
 * content, so with the real height a `100vh` section and its frame would grow each other.
 */
const INLINE_VIEWPORT_HEIGHT = 640;

// An inline page is as tall as its content, so the chat is the only vertical scroll; only a
// page wider than the chat scrolls, sideways. flow-root keeps the margins of the first and
// last child inside <body>: they would collapse out of a plain body, be missing from its
// height, and leave the frame that much too short. The html height makes percent heights on
// <body> resolve to its content; `fill` serves a page that has no content height at all, such
// as a map at 100%. `limited` is the fallback for a page that grows with its frame.
const KIT_INLINE_CSS = `
html{height:auto!important;overflow-x:auto!important;overflow-y:hidden!important}
body{display:flow-root;overflow:visible!important}
html[data-paseo-fill]{height:${INLINE_VIEWPORT_HEIGHT}px!important}
html[data-paseo-limited]{overflow-y:auto!important}
`;

/** Backstop for a page whose growth the kit cannot tie to its frame. */
const INLINE_MAX_HEIGHT = 200_000;

/**
 * An expression for the height a page's content needs. The body's box and margins, plus what
 * hangs out of it: children of a fixed-height body, absolute elements. None of it depends on
 * the window height, unlike the document's scrollHeight, which never reports less.
 */
export const PAGE_CONTENT_HEIGHT_JS = `(function(){
    var body = document.body;
    if (!body) return 0;
    var rect = body.getBoundingClientRect();
    var style = window.getComputedStyle(body);
    var height = rect.height + parseFloat(style.marginTop || "0") + parseFloat(style.marginBottom || "0");
    if (document.compatMode === "CSS1Compat") height = Math.max(height, rect.top + window.scrollY + body.scrollHeight);
    var children = body.children;
    for (var i = 0; i < children.length; i++) height = Math.max(height, children[i].getBoundingClientRect().bottom + window.scrollY);
    return Math.ceil(height);
  })()`;

/**
 * Runs before the page's own scripts. Reports the content height, routes link clicks to
 * the host (pages cannot open windows), applies theme updates, and exposes `paseo.chart` and
 * `paseo.send`.
 * Media starts paused: the kit drops `autoplay` and refuses `play()` until the reader has
 * interacted with the page, so opening or re-mounting a chat never starts a video. Native
 * controls do not go through `play()` and keep working.
 * Plain ES5-ish source: it is a string, so no bundler or minifier touches it.
 */
const KIT_SCRIPT = `
(function(){
  var BRIDGE = __BRIDGE__;
  // False in the full-size viewer, where the page scrolls in a window of a fixed size.
  var INLINE = __INLINE__;
  var SEND = __SEND__;
  // The page's own scripts could read the key here and send without a click.
  if (document.currentScript) document.currentScript.textContent = "";
  var theme = __THEME__;
  var charts = [];
  var libs = null;
  var interacted = false;
  function markInteracted(event){ if (event.isTrusted) interacted = true; }
  window.addEventListener("pointerdown", markInteracted, true);
  window.addEventListener("keydown", markInteracted, true);
  window.addEventListener("touchstart", markInteracted, true);
  var mediaProto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  if (mediaProto) {
    var nativePlay = mediaProto.play;
    mediaProto.play = function(){
      if (interacted) return nativePlay.apply(this, arguments);
      return Promise.reject(new DOMException("Media plays only after the reader interacts with the page.", "NotAllowedError"));
    };
    var autoplay = Object.getOwnPropertyDescriptor(mediaProto, "autoplay");
    if (autoplay && autoplay.configurable) {
      Object.defineProperty(mediaProto, "autoplay", { configurable: true, enumerable: autoplay.enumerable, get: autoplay.get, set: function(){} });
    }
  }
  function dropAutoplay(node){
    if (!node || node.nodeType !== 1) return;
    if (node.hasAttribute("autoplay") && (node.tagName === "VIDEO" || node.tagName === "AUDIO")) node.removeAttribute("autoplay");
    var nested = node.querySelectorAll ? node.querySelectorAll("video[autoplay],audio[autoplay]") : [];
    for (var i = 0; i < nested.length; i++) nested[i].removeAttribute("autoplay");
  }
  // Records arrive before any media has data to autoplay with, so removal always wins.
  if (window.MutationObserver) new MutationObserver(function(records){
    for (var i = 0; i < records.length; i++) {
      var record = records[i];
      if (record.type === "attributes") dropAutoplay(record.target);
      else for (var j = 0; j < record.addedNodes.length; j++) dropAutoplay(record.addedNodes[j]);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["autoplay"] });
  function post(message){
    message.source = ${JSON.stringify(PAGE_FRAME_SOURCE)};
    try {
      if (BRIDGE === "webview") {
        if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(message));
      } else if (window.parent && window.parent !== window) {
        window.parent.postMessage(message, "*");
      }
    } catch (error) {}
  }
  function applyTheme(next){
    theme = next;
    var root = document.documentElement;
    for (var key in next.vars) root.style.setProperty(key, next.vars[key]);
    root.style.colorScheme = next.colorScheme;
    root.setAttribute("data-theme", next.colorScheme);
    for (var i = 0; i < charts.length; i++) charts[i].redraw();
  }
  // An inline page has no viewport of its own height, so vh units become pixels. A 100vh
  // minimum only asks to fill the window, which the frame does by fitting the page.
  function fixViewportUnits(style){
    if (!style || style.cssText.indexOf("vh") < 0) return;
    for (var i = style.length - 1; i >= 0; i--) {
      var name = style[i], value = style.getPropertyValue(name);
      if (!/\\d[sdl]?vh\\b/i.test(value)) continue;
      var fixed = name === "min-height" && /\\b100[sdl]?vh\\b/i.test(value)
        ? "0px"
        : value.replace(/(\\d*\\.?\\d+)[sdl]?vh\\b/gi, function(match, amount){ return amount * ${INLINE_VIEWPORT_HEIGHT / 100} + "px"; });
      style.setProperty(name, fixed, style.getPropertyPriority(name));
    }
  }
  function fixRules(rules){
    for (var i = 0; i < rules.length; i++) {
      fixViewportUnits(rules[i].style);
      if (rules[i].cssRules) fixRules(rules[i].cssRules);
    }
  }
  function fixSheets(){
    var sheets = Array.prototype.slice.call(document.styleSheets).concat(document.adoptedStyleSheets || []);
    for (var i = 0; i < sheets.length; i++) {
      // Reading the rules of a cross-origin sheet throws; the growth limit covers those.
      try { fixRules(sheets[i].cssRules); } catch (error) {}
    }
  }
  function fixInlineStyles(root){
    fixViewportUnits(root.style);
    var styled = root.querySelectorAll('[style*="vh"]');
    for (var i = 0; i < styled.length; i++) fixViewportUnits(styled[i].style);
  }
  // Styles a page adds after load: Tailwind's browser build, a script that sizes an element.
  function fixAddedStyles(records){
    var sheetsChanged = false;
    for (var i = 0; i < records.length; i++) {
      var record = records[i], target = record.target;
      if (record.type === "attributes") {
        if (record.attributeName === "style") fixViewportUnits(target.style);
        continue;
      }
      if (target.tagName === "STYLE" || (target.parentNode && target.parentNode.tagName === "STYLE")) sheetsChanged = true;
      for (var j = 0; j < record.addedNodes.length; j++) {
        var node = record.addedNodes[j];
        if (node.nodeType !== 1) continue;
        if (node.tagName === "STYLE" || node.querySelector("style")) sheetsChanged = true;
        fixInlineStyles(node);
      }
    }
    if (sheetsChanged) fixSheets();
  }
  var lastHeight = -1;
  // False while an ancestor of this frame is display:none: nothing has a box then.
  function shown(){ return document.documentElement.getClientRects().length > 0 && window.innerHeight > 0; }
  // A page that sizes itself from window.innerHeight changes each time its frame does, without
  // end. Animations and content that builds itself in steps look the same at first, so after a
  // long run of such steps the kit withholds one: a page that changes anyway is building
  // itself; one that waits for its frame, twice, has no height of its own.
  var ECHO_MS = 500, RUN_MS = 1000, RUN_GROWTH = 20000, HOLD_MS = 1000;
  var frameWidth = window.innerWidth, frameChangedAt = 0;
  var run = null, holding = false, limited = false;
  window.addEventListener("resize", function(){
    frameChangedAt = window.innerWidth === frameWidth ? Date.now() : 0;
    frameWidth = window.innerWidth;
  });
  function contentHeight(){
    var height = ${PAGE_CONTENT_HEIGHT_JS};
    // A classic horizontal scrollbar takes its height from the frame.
    return BRIDGE === "iframe" ? height + window.innerHeight - document.documentElement.clientHeight : height;
  }
  function sendHeight(height){
    lastHeight = height;
    post({ type: "height", height: height, limited: limited });
  }
  function limitHeight(height){
    limited = true;
    document.documentElement.setAttribute("data-paseo-limited", "");
    sendHeight(height);
  }
  function holdGrowth(held){
    holding = true;
    setTimeout(function(){
      holding = false;
      if (!shown() || contentHeight() !== held) { run = null; measure(); return; }
      if (++run.holds > 2) { limitHeight(${INLINE_VIEWPORT_HEIGHT}); return; }
      sendHeight(held);
    }, HOLD_MS);
  }
  function measure(){
    if (!INLINE || limited || holding || !document.body || !shown()) return;
    var height = contentHeight(), now = Date.now();
    if (height === lastHeight) return;
    if (!run || now - frameChangedAt > ECHO_MS) run = { from: height, start: now, holds: 0 };
    else if (run.holds > 0 || now - run.start > RUN_MS || height - run.from > RUN_GROWTH) { holdGrowth(height); return; }
    if (height > ${INLINE_MAX_HEIGHT}) limitHeight(${INLINE_MAX_HEIGHT});
    else sendHeight(height);
  }
  // A frame scrolled out of the window gets no animation frames. The timer measures it too, so
  // a page grows while it is off screen and not under the reader who scrolls back to it.
  var measureTimer = 0;
  function scheduleMeasure(){
    if (measureTimer) return;
    function run(){
      if (!measureTimer) return;
      clearTimeout(measureTimer);
      measureTimer = 0;
      measure();
    }
    measureTimer = setTimeout(run, 200);
    requestAnimationFrame(run);
  }
  function recolor(value){
    if (typeof value === "string") {
      var mapped = RECOLOR[value.toLowerCase()];
      return mapped === undefined ? value : theme.palette[mapped % theme.palette.length];
    }
    if (Array.isArray(value)) return value.map(recolor);
    if (value && typeof value === "object") {
      var out = {};
      for (var key in value) out[key] = recolor(value[key]);
      return out;
    }
    return value;
  }
  var RECOLOR = __RECOLOR__;
  function loadLibs(){
    if (libs) return libs;
    libs = new Promise(function(resolve, reject){
      var script = document.createElement("script");
      script.src = ${JSON.stringify(PAGE_KIT_ECHARTS_URL)};
      script.onload = function(){ resolve(window.echarts); };
      script.onerror = function(){ reject(new Error("paseo.chart: ECharts failed to load")); };
      document.head.appendChild(script);
    }).then(function(echarts){
      return import(${JSON.stringify(PAGE_KIT_FLINT_URL)}).then(function(flint){
        return { echarts: echarts, flint: flint };
      });
    });
    return libs;
  }
  function withInteractions(option){
    var out = {};
    for (var key in option) out[key] = option[key];
    if (!out.tooltip) out.tooltip = { trigger: "axis", axisPointer: { type: "cross" } };
    return out;
  }
  function chart(target, spec){
    var element = typeof target === "string" ? document.querySelector(target) : target;
    if (!element) return Promise.reject(new Error("paseo.chart: no element for " + target));
    if (!element.style.height && element.getBoundingClientRect().height < 40) element.style.height = "320px";
    return loadLibs().then(function(lib){
      var isFlint = spec && typeof spec === "object" && spec.chart_spec;
      var entry = { instance: null, redraw: null };
      entry.redraw = function(){
        var option = isFlint ? recolor(lib.flint.assembleECharts(spec)) : spec;
        // Flint lays out margins and label rotation for the height it reports; a shorter
        // box squashes the plot. chart_spec.baseSize is how a page asks for another size.
        if (isFlint && typeof option._height === "number") element.style.height = option._height + "px";
        delete option._width; delete option._height; delete option._dataLength;
        if (entry.instance) entry.instance.dispose();
        entry.instance = lib.echarts.init(element, theme.chart, { renderer: "canvas" });
        entry.instance.setOption(withInteractions(option), true);
      };
      entry.redraw();
      charts.push(entry);
      if (window.ResizeObserver) new ResizeObserver(function(){ entry.instance && entry.instance.resize(); }).observe(element);
      scheduleMeasure();
      return entry.instance;
    });
  }
  // Reader state that outlives the frame. The chat unmounts a frame when its tab is evicted
  // or its row scrolls out of the virtualized list, and the next mount loads a fresh
  // document. The kit reports scroll positions, form values, open <details>, and selected
  // tabs to the host (state messages); the host hands the last report back at load. Pages
  // keep anything else through paseo.state.
  var state = { scroll: {}, forms: {}, details: {}, selected: [], user: {}, sent: {} };
  var initialState = __STATE__;
  var restoring = false;
  if (initialState && typeof initialState === "object") {
    for (var stateKey in state) {
      var stored = initialState[stateKey];
      if (stored && typeof stored === "object" && Array.isArray(stored) === Array.isArray(state[stateKey])) state[stateKey] = stored;
    }
    restoring = state.selected.length > 0 || Object.keys(state.scroll).length > 0 || Object.keys(state.forms).length > 0 || Object.keys(state.details).length > 0;
  }
  var SELECTED = '[role="tab"][aria-selected="true"],[aria-pressed="true"],button.active';
  var saveTimer = 0;
  function saveState(){
    if (saveTimer) return;
    saveTimer = setTimeout(function(){
      saveTimer = 0;
      if (!restoring) post({ type: "state", state: state });
    }, 100);
  }
  // Elements are addressed by id, else by child indexes down from <body>.
  function pathOf(element){
    if (element.id) return "#" + element.id;
    var parts = [];
    while (element && element !== document.body) {
      var parent = element.parentElement;
      if (!parent) return null;
      var index = 0, sibling = element;
      while ((sibling = sibling.previousElementSibling)) index++;
      parts.unshift(index);
      element = parent;
    }
    return element ? parts.join(".") : null;
  }
  function resolvePath(path){
    if (path.charAt(0) === "#") return document.getElementById(path.slice(1));
    var element = document.body, parts = path.split(".");
    for (var i = 0; element && i < parts.length; i++) element = element.children[Number(parts[i])];
    return element || null;
  }
  document.addEventListener("scroll", function(event){
    // See setVisible: the scroll event of a reset arrives while wasHidden is still set.
    if (restoring || wasHidden || !shown()) return;
    var target = event.target;
    if (target === document) state.scroll.doc = [window.scrollX, window.scrollY];
    else if (target && target.nodeType === 1) {
      var path = pathOf(target);
      if (path !== null) state.scroll[path] = [target.scrollLeft, target.scrollTop];
    }
    saveState();
  }, true);
  function onField(event){
    if (restoring) return;
    var target = event.target;
    var tag = target && target.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") return;
    if (target.type === "password" || target.type === "file") return;
    var path = pathOf(target);
    if (path === null) return;
    state.forms[path] = target.type === "checkbox" || target.type === "radio" ? { c: target.checked } : { v: target.value };
    saveState();
  }
  document.addEventListener("input", onField, true);
  document.addEventListener("change", onField, true);
  document.addEventListener("toggle", function(event){
    var target = event.target;
    if (restoring || !target || target.tagName !== "DETAILS") return;
    var path = pathOf(target);
    if (path === null) return;
    state.details[path] = target.open;
    saveState();
  }, true);
  // A tab switch is a click whose handler runs after this one, so read the result next tick.
  document.addEventListener("click", function(){
    if (restoring) return;
    setTimeout(function(){
      if (restoring) return;
      var nodes = document.querySelectorAll(SELECTED), paths = [];
      for (var i = 0; i < nodes.length && paths.length < 64; i++) {
        var path = pathOf(nodes[i]);
        if (path !== null) paths.push(path);
      }
      state.selected = paths;
      saveState();
    }, 0);
  }, true);
  // The page builds its content on its own schedule (module scripts, CDN imports), so each
  // piece of state is applied once its element exists. Scroll is retried until the content
  // is tall enough. The reader's first input ends the restore, and nothing reports while it
  // runs: a scroll clamped by half-built content must not overwrite the saved position.
  var applied = {};
  var restoreStartedAt = 0;
  function applyState(){
    var done = true, i, path, element;
    for (i = 0; i < state.selected.length; i++) {
      path = state.selected[i];
      if (applied["s" + path]) continue;
      element = resolvePath(path);
      if (!element) { done = false; continue; }
      applied["s" + path] = true;
      if (!element.matches(SELECTED)) element.click();
    }
    for (path in state.forms) {
      if (applied["f" + path]) continue;
      element = resolvePath(path);
      if (!element) { done = false; continue; }
      applied["f" + path] = true;
      var field = state.forms[path];
      if (field && field.c !== undefined) {
        if (element.checked !== field.c) { element.checked = field.c; element.dispatchEvent(new Event("change", { bubbles: true })); }
      } else if (field && element.value !== field.v) {
        element.value = field.v;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    for (path in state.details) {
      if (applied["d" + path]) continue;
      element = resolvePath(path);
      if (!element) { done = false; continue; }
      applied["d" + path] = true;
      element.open = !!state.details[path];
    }
    if (!applyScroll()) done = false;
    return done;
  }
  function applyScroll(){
    var done = true, path, element;
    for (path in state.scroll) {
      var position = state.scroll[path];
      if (!position || position.length !== 2) continue;
      if (path === "doc") {
        window.scrollTo(position[0], position[1]);
        if (Math.abs(window.scrollY - position[1]) > 2) done = false;
        continue;
      }
      element = resolvePath(path);
      if (!element) { done = false; continue; }
      element.scrollLeft = position[0];
      element.scrollTop = position[1];
      if (Math.abs(element.scrollTop - position[1]) > 2) done = false;
    }
    return done;
  }
  function endRestore(){
    if (!restoring) return;
    restoring = false;
    saveState();
  }
  function restoreTick(){
    if (!restoring) return;
    if (applyState() || Date.now() - restoreStartedAt > 5000) endRestore();
    else setTimeout(restoreTick, 100);
  }
  function startRestore(){
    if (!restoring) return;
    restoreStartedAt = Date.now();
    restoreTick();
  }
  function readerInput(event){ if (event.isTrusted) endRestore(); }
  // Chromium (Electron included) drops the viewport scroll offset of a frame whose ancestor
  // goes display:none, without reloading it: a retained chat tab hidden behind another tab
  // comes back at the top. A hidden frame runs no observers, so the host, which sees the
  // frame lose and regain its box, reports it (a visibility message). While hidden nothing
  // is recorded, because the reset arrives as a scroll event to 0 once the frame is shown
  // again; the saved offsets are put back then.
  var wasHidden = false;
  function setVisible(visible){
    if (!visible) { wasHidden = true; return; }
    if (!wasHidden) return;
    wasHidden = false;
    restoring = true;
    restoreStartedAt = Date.now();
    resumeTick();
  }
  function resumeTick(){
    if (!restoring) return;
    if (applyScroll() || Date.now() - restoreStartedAt > 2000) endRestore();
    else setTimeout(resumeTick, 50);
  }
  window.addEventListener("pointerdown", readerInput, true);
  window.addEventListener("wheel", readerInput, true);
  window.addEventListener("keydown", readerInput, true);
  window.addEventListener("touchstart", readerInput, true);
  // paseo.send: the reader's input goes to the agent that showed the page, as his message. Each
  // click or key press of his allows one, so a page cannot send while it loads or in a loop.
  var GESTURE_MS = 5000;
  var gestureAt = 0, sendCount = 0, pendingSends = {};
  function markGesture(event){
    if (!event.isTrusted || event.repeat) return;
    if (event.type === "keydown" && /^(Shift|Control|Alt|Meta|CapsLock|Escape)$/.test(event.key)) return;
    gestureAt = Date.now();
  }
  // A slider's change event comes after pointerup and before click.
  window.addEventListener("pointerup", markGesture, true);
  window.addEventListener("click", markGesture, true);
  window.addEventListener("keydown", markGesture, true);
  function send(data, options){
    var result = function(error){ return Promise.resolve(error ? { ok: false, error: error } : { ok: true }); };
    var label = options && options.label != null ? String(options.label) : "";
    var json;
    try { json = JSON.stringify(data); } catch (error) {}
    if (json === undefined) return result("paseo.send takes text or JSON data.");
    if (json.length > ${PAGE_SEND_MAX_CHARS}) return result("Too long to send: " + json.length + " of at most ${PAGE_SEND_MAX_CHARS} characters.");
    var isPressed = Date.now() - gestureAt < GESTURE_MS;
    if (SEND === "log") {
      console.log("paseo.send (preview, not sent)" + (isPressed ? "" : ", without a click or key press, which fails in the chat") + ": " + JSON.stringify({ label: label, data: data }));
      return result();
    }
    if (!SEND) return result("This page is not open in its chat, so nothing was sent.");
    if (!isPressed) return result("Nothing was sent: each send needs its own click or key press.");
    gestureAt = 0;
    var id = String(++sendCount);
    return new Promise(function(resolve){
      pendingSends[id] = resolve;
      post({ type: "send", key: SEND.key, id: id, data: json, label: label.slice(0, 1000) });
    });
  }
  function settleSend(message){
    var resolve = pendingSends[message.id];
    if (!resolve) return;
    delete pendingSends[message.id];
    if (!message.ok) { resolve({ ok: false, error: String(message.error || "") }); return; }
    // The host keeps the state of a page that has sent something, also across a restart of the app.
    state.sent = { count: (state.sent.count || 0) + 1 };
    saveState();
    resolve({ ok: true });
  }
  window.paseo = {
    get theme(){ return theme; },
    chart: chart,
    send: send,
    open: function(url){ post({ type: "open", url: String(url) }); },
    state: {
      get: function(key){ return state.user[key]; },
      set: function(key, value){ state.user[key] = value; saveState(); }
    }
  };
  function receive(message){
    if (!message || message.source !== ${JSON.stringify(PAGE_HOST_SOURCE)}) return;
    if (message.type === "theme" && message.theme) applyTheme(message.theme);
    if (message.type === "visibility") setVisible(message.visible === true);
    if (message.type === "threads") setThreads(message);
    if (message.type === "start-thread") startThread();
    if (message.type === "send-result") settleSend(message);
  }
  window.__paseoPageReceive = receive;
  window.addEventListener("message", function(event){ receive(event.data); });
  document.addEventListener("click", function(event){
    var node = event.target;
    while (node && node.nodeType === 1 && node.tagName !== "A") node = node.parentElement;
    if (!node || node.tagName !== "A") return;
    var href = node.getAttribute("href") || "";
    if (/^https?:\\/\\//i.test(href)) {
      event.preventDefault();
      post({ type: "open", url: href });
      return;
    }
    event.preventDefault();
    // A fragment resolves against the host's URL in a srcdoc document, so following it would
    // load the app into the frame. scrollIntoView also scrolls the chat around the frame.
    var target = href.charAt(0) === "#" ? document.getElementById(href.slice(1)) : null;
    if (!target) return;
    if (target.getBoundingClientRect().top < node.getBoundingClientRect().top) reportScrollUp();
    target.scrollIntoView();
  }, true);
  // Scrolling over the page moves the chat, but the chat never sees the input. It has to see
  // an upward scroll to stop following the newest message, or its next layout pulls the reader
  // back down. The host replays this report as a wheel event on the frame.
  function reportScrollUp(){ if (BRIDGE === "iframe" && INLINE) post({ type: "scroll-up" }); }
  function scrollsUp(node){
    while (node && node.nodeType !== 1) node = node.parentNode;
    for (; node; node = node.parentElement) {
      if (node.scrollTop > 0 && /auto|scroll/.test(window.getComputedStyle(node).overflowY)) return true;
    }
    return false;
  }
  window.addEventListener("wheel", function(event){
    if (event.deltaY < 0 && !event.ctrlKey && !event.defaultPrevented && !scrollsUp(event.target)) reportScrollUp();
  }, { passive: true });
  var touchY = null;
  window.addEventListener("touchstart", function(event){ touchY = event.touches[0] ? event.touches[0].clientY : null; }, { passive: true });
  window.addEventListener("touchmove", function(event){
    var y = event.touches[0] ? event.touches[0].clientY : null;
    if (y !== null && touchY !== null && y > touchY + 1 && !event.defaultPrevented && !scrollsUp(event.target)) reportScrollUp();
    touchY = y;
  }, { passive: true });
  window.addEventListener("keydown", function(event){
    var up = event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey);
    var target = event.target;
    if (!up || event.defaultPrevented || !target || target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    if (!scrollsUp(target)) reportScrollUp();
  });
  // Focus inside the page keeps keys away from the host, so the full-size viewer could not
  // see Escape. Report it once dispatch is over, unless a page handler consumed it
  // (preventDefault); the inline frame ignores the report.
  window.addEventListener("keydown", function(event){
    if (event.key !== "Escape" || event.isComposing) return;
    setTimeout(function(){ if (!event.defaultPrevented) post({ type: "escape" }); }, 0);
  });
  // Threads on the page's text. The host draws the button and the marks; the page finds the text.
  var threads = [], openPassages = [], threadsTimer = 0, placesSent = "", selectionTimer = 0, selectionSent = false, pointerAt = null, litPassages = [];
  function squash(text){ return text.replace(/\\s+/g, ""); }
  function pageText(){
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), runs = [], text = "", node;
    while ((node = walker.nextNode())) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(node.parentNode.nodeName)) continue;
      runs.push({ node: node, start: text.length });
      text += squash(node.data);
    }
    return { runs: runs, text: text };
  }
  function shared(left, right, fromEnd){
    var n = 0, max = Math.min(left.length, right.length);
    while (n < max && (fromEnd ? left[left.length - 1 - n] === right[right.length - 1 - n] : left[n] === right[n])) n++;
    return n;
  }
  function pointIn(runs, at){
    for (var i = runs.length - 1; i >= 0; i--) {
      var data = runs[i].node.data;
      if (runs[i].start > at || !squash(data)) continue;
      for (var offset = 0, left = at - runs[i].start; offset < data.length; offset++) {
        if (/\\s/.test(data[offset])) continue;
        if (left-- === 0) return { node: runs[i].node, offset: offset };
      }
      return null;
    }
    return null;
  }
  // As quoteRange in the app: whitespace is ignored, and the surroundings pick between equals.
  function findPassage(page, passage){
    var quote = squash(passage.quote), before = squash(passage.before), after = squash(passage.after), best = -1, bestScore = -1;
    if (!quote) return null;
    for (var at = page.text.indexOf(quote); at >= 0; at = page.text.indexOf(quote, at + 1)) {
      var end = at + quote.length;
      var score = shared(page.text.slice(Math.max(0, at - before.length), at), before, true) + shared(page.text.slice(end, end + after.length), after, false);
      if (score > bestScore) { best = at; bestScore = score; }
    }
    var from = best < 0 ? null : pointIn(page.runs, best), to = best < 0 ? null : pointIn(page.runs, best + quote.length - 1);
    if (!from || !to) return null;
    var range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset + 1);
    return range;
  }
  function edges(rect){ return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }; }
  function isDrawn(element){
    var rect = element.getBoundingClientRect();
    // The text of closed details has a size, and only this tells that it is not drawn.
    return rect.width > 0 && rect.height > 0 && (!element.checkVisibility || element.checkVisibility());
  }
  // A passage in a closed part is where the reader can open that part: at its summary, or else at
  // the end of what is drawn before it.
  function placeOf(range){
    var hidden = null, element = range.startContainer.parentElement, rect = range.getBoundingClientRect();
    if (isDrawn(element) && rect.width > 0 && rect.height > 0) return edges(rect);
    while (element && !isDrawn(element)) { hidden = element; element = element.parentElement; }
    if (!element) return null;
    var before = hidden && hidden.previousElementSibling;
    if (element.nodeName === "DETAILS") before = element.querySelector("summary");
    while (before && !isDrawn(before)) before = before.previousElementSibling;
    rect = (before || element).getBoundingClientRect();
    var top = before ? Math.max(rect.top, rect.bottom - 24) : rect.top;
    return { left: rect.left, top: top, right: rect.right, bottom: Math.min(rect.bottom, top + 24) };
  }
  function placeThreads(){
    threadsTimer = 0;
    if (!shown()) return;
    var page = threads.length ? pageText() : null, places = {}, lit = [], open = [];
    litPassages = [];
    for (var i = 0; i < threads.length; i++) {
      var range = findPassage(page, threads[i]);
      if (!range) continue;
      (threads[i].isOpen ? open : lit).push(range);
      litPassages.push({ id: threads[i].id, isOpen: threads[i].isOpen, range: range });
      var place = placeOf(range);
      if (place) places[threads[i].id] = place;
    }
    if (window.Highlight && CSS.highlights) {
      CSS.highlights.set("paseo-thread", new (Function.prototype.bind.apply(Highlight, [null].concat(lit)))());
      CSS.highlights.set("paseo-thread-open", new (Function.prototype.bind.apply(Highlight, [null].concat(open)))());
    }
    var key = JSON.stringify(places);
    if (key === placesSent) return;
    placesSent = key;
    post({ type: "thread-places", places: places });
  }
  // As createPointTest and observeThreadClicks in the app (packages/app/src/threads/thread-clicks.web.ts).
  function passagesAt(x, y){
    var caret = document.caretPositionFromPoint ? document.caretPositionFromPoint(x, y) : document.caretRangeFromPoint(x, y);
    var node = caret && (caret.offsetNode || caret.startContainer), offset = caret && (caret.offsetNode ? caret.offset : caret.startOffset);
    if (!node || node.nodeType !== 3) return [];
    return litPassages.filter(function(passage){
      var range = passage.range;
      if (!range.isPointInRange(node, offset)) return false;
      var part = document.createRange();
      part.selectNodeContents(node);
      if (node === range.startContainer) part.setStart(node, range.startOffset);
      if (node === range.endContainer) part.setEnd(node, range.endOffset);
      return Array.prototype.some.call(part.getClientRects(), function(rect){ return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom; });
    });
  }
  if (INLINE) {
    var pressTimer = 0, touchedAt = null;
    var pressPassage = function(event, byTouch){
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!event.target.closest || event.target.closest("a,button,input,select,textarea,summary,label,[onclick],[role=button],[role=link],[role=checkbox],[role=tab]")) return;
      var pressed = passagesAt(event.clientX, event.clientY);
      if (!pressed.length) return;
      var atOnce = byTouch || pressed.every(function(passage){ return passage.isOpen; });
      pressTimer = setTimeout(function(){
        if (document.getSelection().isCollapsed) post({ type: "thread-press", ids: pressed.map(function(passage){ return passage.id; }), byTouch: byTouch });
      }, atOnce ? 0 : 250);
    };
    window.addEventListener("pointerdown", function(event){
      clearTimeout(pressTimer);
      touchedAt = event.pointerType === "touch" ? { x: event.clientX, y: event.clientY, time: event.timeStamp } : null;
    }, true);
    // iOS sends no click for text that nothing marks as clickable.
    window.addEventListener("pointerup", function(event){
      if (!touchedAt || event.timeStamp - touchedAt.time > 400 || Math.abs(event.clientX - touchedAt.x) + Math.abs(event.clientY - touchedAt.y) > 10) return;
      pressPassage(event, true);
    });
    window.addEventListener("click", function(event){ if (!touchedAt && event.detail === 1) pressPassage(event, false); });
    window.addEventListener("pointermove", function(event){
      if (event.pointerType !== "mouse" || event.buttons || !document.body) return;
      document.documentElement.toggleAttribute("data-paseo-thread-text", litPassages.length > 0 && passagesAt(event.clientX, event.clientY).length > 0);
    });
  }
  function scheduleThreads(){ if (threads.length && !threadsTimer) threadsTimer = setTimeout(placeThreads, 60); }
  function setThreads(message){
    var before = openPassages;
    threads = Array.isArray(message.threads) ? message.threads : [];
    openPassages = threads.filter(function(thread){ return thread.isOpen; }).map(function(thread){ return JSON.stringify([thread.before, thread.quote, thread.after]); });
    // The thread lights its passage from here on. The same one again is a new thread that got its id.
    if (openPassages.some(function(passage){ return before.indexOf(passage) < 0; })) document.getSelection().removeAllRanges();
    placesSent = "";
    var style = document.getElementById("paseo-threads") || document.head.appendChild(document.createElement("style"));
    style.id = "paseo-threads";
    style.textContent = "::highlight(paseo-thread){background-color:" + message.colors.thread + "}::highlight(paseo-thread-open){background-color:" + message.colors.open + "}html[data-paseo-thread-text] *{cursor:pointer!important}";
    placeThreads();
  }
  function readSelection(){
    var selection = document.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    var range = selection.getRangeAt(0), quote = range.toString().trim();
    if (!quote || !document.body.contains(range.commonAncestorContainer)) return null;
    var before = document.createRange(), after = document.createRange();
    before.setStart(document.body, 0);
    before.setEnd(range.startContainer, range.startOffset);
    after.setStart(range.endContainer, range.endOffset);
    after.setEnd(document.body, document.body.childNodes.length);
    var rects = Array.prototype.slice.call(range.getClientRects(), 0, 500).filter(function(rect){ return rect.width > 0; });
    return { quote: quote, before: before.toString().slice(-64), after: after.toString().slice(0, 64), rects: rects.map(edges), pointer: pointerAt };
  }
  function sendSelection(){
    var selection = readSelection();
    if (!selection && !selectionSent) return;
    selectionSent = !!selection;
    post({ type: "selection", selection: selection });
  }
  function editing(target){
    return !!(target && target.closest && target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false])"));
  }
  function startThread(){
    if (!readSelection()) return false;
    sendSelection();
    post({ type: "start-thread" });
    return true;
  }
  if (BRIDGE === "iframe" && INLINE) {
    // The host's rules (packages/app/src/threads/selection-end.web.ts): told as soon as the button
    // or the last held key is released, and not before.
    var selecting = false, keyHeld = false, keyChanged = false;
    var rightCommand = false;
    var endSelection = function(){ if (!selecting && !keyHeld) sendSelection(); };
    var hideSelection = function(){ if (selectionSent) { selectionSent = false; post({ type: "selection", selection: null }); } };
    var releaseKeys = function(){ rightCommand = false; keyHeld = false; if (keyChanged) endSelection(); keyChanged = false; };
    document.addEventListener("selectionchange", function(){
      if (selecting) return;
      if (keyHeld) { keyChanged = true; hideSelection(); }
      else endSelection();
    });
    window.addEventListener("pointerdown", function(){ rightCommand = false; clearTimeout(selectionTimer); selecting = true; hideSelection(); }, true);
    window.addEventListener("pointerup", function(event){
      selecting = false;
      pointerAt = { x: event.clientX, y: event.clientY };
      // A click into the selection clears it right after this event.
      selectionTimer = setTimeout(endSelection, 0);
    }, true);
    window.addEventListener("pointercancel", function(){ selecting = false; endSelection(); }, true);
    window.addEventListener("keydown", function(event){
      keyHeld = true;
      if (event.code === "MetaRight" && event.repeat) return;
      rightCommand = event.code === "MetaRight" && /^Mac/.test(navigator.platform) && event.isTrusted &&
        !event.isComposing && !event.altKey && !event.ctrlKey && !event.shiftKey && !editing(event.target);
    }, true);
    window.addEventListener("keyup", function(event){
      var alone = rightCommand && event.code === "MetaRight" && event.isTrusted;
      rightCommand = false;
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
      releaseKeys();
      if (alone && !editing(event.target)) startThread();
    }, true);
    window.addEventListener("blur", releaseKeys);
    window.addEventListener("resize", scheduleThreads);
    window.addEventListener("scroll", scheduleThreads, true);
    window.addEventListener("keydown", function(event){
      if (event.defaultPrevented || !event.isTrusted || event.isComposing || event.altKey) return;
      var plain = !event.shiftKey && !event.metaKey && !event.ctrlKey && !editing(event.target);
      if (plain && SEND && SEND.key && !event.repeat && event.keyCode !== 229 && /^[epd]$/i.test(event.key) &&
          !editing(document.activeElement) && !document.activeElement.closest('.cm-editor,.monaco-editor,.xterm,[role=textbox],[role=searchbox]')) {
        var selection = readSelection();
        if (!selection) return;
        event.preventDefault();
        gestureAt = 0;
        post({ type: "thread-key", key: SEND.key, letter: event.key.toLowerCase(), selection: selection });
        document.getSelection().removeAllRanges();
        return;
      }
      var hasCommand = event.metaKey !== event.ctrlKey;
      var isTab = event.key === "Tab" && plain;
      var isShortcut = event.key.toLowerCase() === "m" && event.shiftKey && hasCommand;
      if ((isTab || isShortcut) && startThread()) event.preventDefault();
    });
  }
  window.open = function(url){ if (url) post({ type: "open", url: String(url) }); return null; };
  applyTheme(theme);
  document.addEventListener("DOMContentLoaded", function(){
    if (INLINE) {
      fixSheets();
      fixInlineStyles(document.documentElement);
      if (window.MutationObserver) new MutationObserver(fixAddedStyles).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["style"], characterData: true });
      document.addEventListener("load", function(event){
        if (event.target.tagName === "LINK") fixSheets();
        scheduleMeasure();
      }, true);
    }
    measure();
    if (window.ResizeObserver) {
      var observer = new ResizeObserver(scheduleMeasure);
      observer.observe(document.documentElement);
      observer.observe(document.body);
    }
    if (window.MutationObserver) new MutationObserver(function(){ scheduleMeasure(); scheduleThreads(); }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    post({ type: "ready" });
    startRestore();
  });
  window.addEventListener("load", function(){
    measure();
    if (INLINE) setTimeout(function(){
      if (shown() && ${PAGE_CONTENT_HEIGHT_JS} === 0) { document.documentElement.setAttribute("data-paseo-fill", ""); measure(); }
    }, 1000);
  });
})();
`;

// The ECharts defaults Flint writes into specs, by index, so the page swaps the same colors
// that `recolorChartSpec` swaps in chat.
const RECOLOR_INDEX: Record<string, number> = Object.fromEntries(
  ECHARTS_DEFAULT_PALETTE.map((color, position) => [color, position]),
);

/** Escapes a JSON value for a `<script>` body, so a `</script>` in a string cannot end it. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildKitHead(input: {
  theme: PageKitTheme;
  bridge: PageBridge;
  inline: boolean;
  state: PageState | null;
  send: PageSending | null;
}): string {
  const { theme, bridge, inline, state, send } = input;
  // A `<` in a value could close the style element; no valid color or font stack needs one.
  const rootVars = Object.entries(theme.vars)
    .map(([key, value]) => `${key}:${value.replace(/[<>]/g, "")}`)
    .join(";");
  // Replacer functions: a `$` in the JSON must not read as a replacement pattern.
  const script = KIT_SCRIPT.replace("__BRIDGE__", () => scriptJson(bridge))
    .replace("__INLINE__", () => scriptJson(inline))
    .replace("__SEND__", () => scriptJson(send))
    .replace("__THEME__", () => scriptJson(theme))
    .replace("__STATE__", () => scriptJson(state))
    .replace("__RECOLOR__", () => scriptJson(RECOLOR_INDEX));
  return [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="color-scheme" content="${theme.colorScheme}">`,
    `<style id="paseo-kit">:root{${rootVars};color-scheme:${theme.colorScheme}}${KIT_CSS}${inline ? KIT_INLINE_CSS : ""}</style>`,
    `<script id="paseo-kit-script">${script}</script>`,
  ].join("");
}

const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i;
const HTML_OPEN_RE = /<html(?:\s[^>]*)?>/i;
const DOCTYPE_RE = /^\s*<!doctype[^>]*>/i;

/**
 * Wraps an agent's HTML in a document that carries the kit. A full document keeps its own
 * head and body; the kit goes first in the head, so the page's own styles win. A document
 * without a doctype gets one: in quirks mode its body would never be shorter than its frame.
 */
export function buildPageDocument(input: {
  html: string;
  theme: PageKitTheme;
  bridge: PageBridge;
  /** The page scrolls in a fixed window (the full-size viewer) instead of fitting its frame. */
  scrolls?: boolean;
  /** What the page last reported through a `state` message; the kit restores it on load. */
  state?: PageState | null;
  send?: PageSending;
}): string {
  const head = buildKitHead({
    theme: input.theme,
    bridge: input.bridge,
    inline: input.scrolls !== true,
    state: input.state ?? null,
    send: input.send ?? null,
  });
  const html = DOCTYPE_RE.test(input.html) ? input.html : `<!doctype html>${input.html}`;
  const headMatch = HEAD_OPEN_RE.exec(html);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    return html.slice(0, at) + head + html.slice(at);
  }
  const htmlMatch = HTML_OPEN_RE.exec(html);
  if (htmlMatch) {
    const at = htmlMatch.index + htmlMatch[0].length;
    return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
  }
  const doctype = DOCTYPE_RE.exec(html)?.[0] ?? "";
  const body = html.slice(doctype.length);
  return `${doctype}<html><head>${head}</head><body>${body}</body></html>`;
}

const VIDEO_PATH_RE = /\.(?:mp4|m4v|mov|webm|ogv)$/i;

/**
 * The page for a URL that names a video file, or null for any other URL. A frame pointed
 * at the file itself gets the browser's media document, which autoplays (Chromium and
 * WebKit both add `autoplay`); this page shows the same video paused, with controls.
 */
export function buildVideoPageHtml(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!VIDEO_PATH_RE.test(parsed.pathname)) return null;
  const src = parsed.href.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<video controls playsinline preload="metadata" src="${src}" style="display:block;width:100%;height:auto;background:#000"></video>`;
}
