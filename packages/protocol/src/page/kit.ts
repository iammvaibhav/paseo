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
  | { source: typeof PAGE_FRAME_SOURCE; type: "height"; height: number }
  | { source: typeof PAGE_FRAME_SOURCE; type: "open"; url: string }
  | { source: typeof PAGE_FRAME_SOURCE; type: "state"; state: PageState }
  /** Escape pressed in the page and not handled by it. */
  | { source: typeof PAGE_FRAME_SOURCE; type: "escape" };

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

/** Narrows an untrusted `postMessage` payload from a page. */
export function parsePageFrameMessage(value: unknown): PageFrameMessage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.source !== PAGE_FRAME_SOURCE) return null;
  if (record.type === "ready") return { source: PAGE_FRAME_SOURCE, type: "ready" };
  if (record.type === "escape") return { source: PAGE_FRAME_SOURCE, type: "escape" };
  if (record.type === "height" && typeof record.height === "number" && record.height >= 0) {
    return { source: PAGE_FRAME_SOURCE, type: "height", height: record.height };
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
 * Runs before the page's own scripts. Reports the content height, routes link clicks to
 * the host (pages cannot open windows), applies theme updates, and exposes `paseo.chart`.
 * Media starts paused: the kit drops `autoplay` and refuses `play()` until the reader has
 * interacted with the page, so opening or re-mounting a chat never starts a video. Native
 * controls do not go through `play()` and keep working.
 * Plain ES5-ish source: it is a string, so no bundler or minifier touches it.
 */
const KIT_SCRIPT = `
(function(){
  var BRIDGE = __BRIDGE__;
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
  var lastHeight = -1;
  // False while an ancestor of this frame is display:none: nothing has a box then.
  function shown(){ return document.documentElement.getClientRects().length > 0 && window.innerHeight > 0; }
  function measure(){
    var body = document.body;
    if (!body || !shown()) return;
    var rect = body.getBoundingClientRect();
    var style = window.getComputedStyle(body);
    var height = Math.ceil(rect.height + parseFloat(style.marginTop || "0") + parseFloat(style.marginBottom || "0"));
    var children = body.children;
    for (var i = 0; i < children.length; i++) {
      var bottom = children[i].getBoundingClientRect().bottom + window.scrollY;
      if (bottom > height) height = Math.ceil(bottom);
    }
    if (Math.abs(height - lastHeight) < 1) return;
    lastHeight = height;
    post({ type: "height", height: height });
  }
  var scheduled = false;
  function scheduleMeasure(){
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function(){ scheduled = false; measure(); });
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
  var state = { scroll: {}, forms: {}, details: {}, selected: [], user: {} };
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
  window.paseo = {
    get theme(){ return theme; },
    chart: chart,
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
    } else if (href.charAt(0) !== "#") {
      event.preventDefault();
    }
  }, true);
  // Focus inside the page keeps keys away from the host, so the full-size viewer could not
  // see Escape. Report it once dispatch is over, unless a page handler consumed it
  // (preventDefault); the inline frame ignores the report.
  window.addEventListener("keydown", function(event){
    if (event.key !== "Escape" || event.isComposing) return;
    setTimeout(function(){ if (!event.defaultPrevented) post({ type: "escape" }); }, 0);
  });
  window.open = function(url){ if (url) post({ type: "open", url: String(url) }); return null; };
  applyTheme(theme);
  document.addEventListener("DOMContentLoaded", function(){
    measure();
    if (window.ResizeObserver) {
      var observer = new ResizeObserver(scheduleMeasure);
      observer.observe(document.documentElement);
      observer.observe(document.body);
    }
    if (window.MutationObserver) new MutationObserver(scheduleMeasure).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    post({ type: "ready" });
    startRestore();
  });
  window.addEventListener("load", measure);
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

function buildKitHead(theme: PageKitTheme, bridge: PageBridge, state: PageState | null): string {
  // A `<` in a value could close the style element; no valid color or font stack needs one.
  const rootVars = Object.entries(theme.vars)
    .map(([key, value]) => `${key}:${value.replace(/[<>]/g, "")}`)
    .join(";");
  // Replacer functions: a `$` in the JSON must not read as a replacement pattern.
  const script = KIT_SCRIPT.replace("__BRIDGE__", () => scriptJson(bridge))
    .replace("__THEME__", () => scriptJson(theme))
    .replace("__STATE__", () => scriptJson(state))
    .replace("__RECOLOR__", () => scriptJson(RECOLOR_INDEX));
  return [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="color-scheme" content="${theme.colorScheme}">`,
    `<style id="paseo-kit">:root{${rootVars};color-scheme:${theme.colorScheme}}${KIT_CSS}</style>`,
    `<script id="paseo-kit-script">${script}</script>`,
  ].join("");
}

const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i;
const HTML_OPEN_RE = /<html(?:\s[^>]*)?>/i;
const DOCTYPE_RE = /^\s*<!doctype[^>]*>/i;

/**
 * Wraps an agent's HTML in a document that carries the kit. A full document keeps its own
 * head and body; the kit goes first in the head, so the page's own styles win.
 */
export function buildPageDocument(input: {
  html: string;
  theme: PageKitTheme;
  bridge: PageBridge;
  /** What the page last reported through a `state` message; the kit restores it on load. */
  state?: PageState | null;
}): string {
  const head = buildKitHead(input.theme, input.bridge, input.state ?? null);
  const { html } = input;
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
  const doctype = DOCTYPE_RE.exec(html)?.[0] ?? "<!doctype html>";
  const body = html.replace(DOCTYPE_RE, "");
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
