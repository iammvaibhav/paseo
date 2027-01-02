/**
 * Glass for VS Code Web inside a browser pane.
 *
 * VS Code paints every part opaque from its own theme, so in the glass theme it would sit as a
 * dark block in the translucent pane. A `<webview>` guest with a transparent page shows the pane
 * behind it, so this clears VS Code's region backgrounds and turns its raised and floating fills
 * into the same washes and tints the app uses (see `GlassTreatment` in styles/theme.ts). It is
 * injected per window, so VS Code opened anywhere else keeps its own theme, and no VS Code
 * setting is read or written.
 *
 * Only a dark VS Code theme gets it: the glass is dark, and a light theme's text would vanish on
 * it. VS Code swaps the class on `.monaco-workbench` when its theme changes, so this follows live.
 */
const STYLE_ID = "paseo-glass";

/**
 * The workbench, with the specificity of an id. VS Code's own rules reach eleven classes and
 * several are `!important`, and each redesign adds more, so the glass rules must not compete on
 * class count.
 */
const WORKBENCH = ":is(#paseo-glass-over-any-class, .monaco-workbench.vs-dark)";

/** The app's glass fills VS Code takes over, so the Appearance → Glass settings reach it. */
export interface BrowserEditorGlassPalette {
  /**
   * VS Code's popups. The dense overlay fill, not the frosted one: VS Code keeps several widgets
   * mounted while hidden, and any element with `backdrop-filter` keeps the whole window on
   * Chromium's slower fallback path (see GlassTreatment.overlay). Sticky headers take it too: they
   * must hide what scrolls under them, and `GlassTreatment.cover` is darker than the pane.
   */
  overlay: string;
  activeTab: string;
  inactiveActiveTab: string;
  input: string;
  /** Blocks inside the editor and the current line. */
  raised: string;
  rowHover: string;
  rowSelected: string;
}

/** Regions. The pane behind the webview already carries the tint; any fill here would double it. */
const CLEARED_VARIABLES = [
  "--vscode-editor-background",
  "--vscode-editorGutter-background",
  "--vscode-editorPane-background",
  "--vscode-editorGroup-emptyBackground",
  "--vscode-editorOverviewRuler-background",
  "--vscode-minimap-background",
  "--vscode-multiDiffEditor-background",
  "--vscode-sideBar-background",
  "--vscode-sideBarTitle-background",
  "--vscode-sideBarSectionHeader-background",
  "--vscode-panel-background",
  "--vscode-panelSectionHeader-background",
  "--vscode-terminal-background",
  "--vscode-editorGroupHeader-tabsBackground",
  "--vscode-editorGroupHeader-noTabsBackground",
  "--vscode-tab-inactiveBackground",
  "--vscode-tab-unfocusedInactiveBackground",
  "--vscode-breadcrumb-background",
  "--vscode-titleBar-activeBackground",
  "--vscode-titleBar-inactiveBackground",
  "--vscode-statusBar-background",
  "--vscode-statusBar-noFolderBackground",
  "--vscode-activityBar-background",
  "--vscode-activityBarTop-background",
  // The "modern UI" layout, on by default since VS Code 1.151, draws the parts as rounded cards
  // with colors of its own.
  "--vscode-surface-background",
  "--vscode-modernSideBar-background",
  "--vscode-modernActivityBar-background",
  "--vscode-modernActivityBar-inactiveBackground",
  "--vscode-modernUI-shellBackground",
  "--vscode-modernUI-inactiveShellBackground",
  "--modern-ui-shell-background",
  "--modern-ui-sidebar-background",
  "--modern-ui-opaque-sidebar-background",
];

/** Things over content. They must stay readable, so none of them is a wash. */
const FLOATING_VARIABLES = [
  "--vscode-editorWidget-background",
  "--vscode-quickInput-background",
  "--vscode-menu-background",
  "--vscode-editorSuggestWidget-background",
  "--vscode-editorHoverWidget-background",
  "--vscode-editorActionList-background",
  "--vscode-breadcrumbPicker-background",
  "--vscode-dropdown-listBackground",
  "--vscode-debugToolBar-background",
  "--vscode-inlineChat-background",
  "--vscode-notifications-background",
  "--vscode-notificationCenterHeader-background",
];

/** Sticky headers inside the regions. */
const STICKY_VARIABLES = [
  "--vscode-editorStickyScroll-background",
  "--vscode-editorStickyScrollGutter-background",
  "--vscode-sideBarStickyScroll-background",
  "--vscode-panelStickyScroll-background",
  "--vscode-terminalStickyScroll-background",
  "--vscode-multiDiffEditor-headerBackground",
];

const INPUT_VARIABLES = [
  "--vscode-input-background",
  "--vscode-dropdown-background",
  "--vscode-commandCenter-background",
];

const RAISED_VARIABLES = [
  "--vscode-diffEditor-unchangedRegionBackground",
  "--vscode-notebook-cellEditorBackground",
  "--vscode-peekViewEditor-background",
  "--vscode-peekViewEditorGutter-background",
  "--vscode-peekViewResult-background",
  "--vscode-peekViewTitle-background",
  "--vscode-editorMarkerNavigation-background",
];

/** VS Code sets these again on inner elements, so inheriting them from the workbench is not enough. */
const CLEARED_TAB_VARIABLES = [
  "--modern-ui-connected-tab-surface",
  "--modern-ui-connected-tab-strip-background",
  "--modern-ui-editor-title-background",
];

// Parts that VS Code also paints with their own rules or inline styles, which the variables above
// do not reach.
const CLEARED_SELECTORS = [
  ".part.editor",
  ".part.editor > .content",
  ".part.sidebar",
  ".part.auxiliarybar",
  ".part.sidebar > .content",
  ".part.auxiliarybar > .content",
  ".part.panel",
  ".part.titlebar",
  ".part.statusbar",
  ".part.activitybar",
  ".part.banner",
  ".monaco-grid-view",
  ".split-view-view",
  ".editor-group-container",
  ".editor-container",
  ".tabs-and-actions-container",
  ".composite.title",
  ".pane-header",
  ".monaco-editor",
  ".monaco-editor .margin",
  ".monaco-editor .monaco-editor-background",
  ".xterm",
  ".xterm .xterm-viewport",
  ".xterm .xterm-scrollable-element",
];

/**
 * VS Code paints three canvases with the theme's background as pixels, out of reach of CSS: the
 * minimap, the overview ruler beside it, and the terminal's WebGL renderer. This makes their
 * background transparent as they draw. The element behind each one has the same color, so they
 * look unchanged when that element is opaque, and the patches can stay when the glass goes.
 *
 * Each patch matches one exact draw call. If a VS Code update changes that call, the canvas is
 * opaque again and nothing else breaks.
 */
const CLEAR_CANVASES_SCRIPT = `
  const clearCanvases = () => {
    if (window.__paseoGlassCanvases) return;
    window.__paseoGlassCanvases = true;
    // VS Code's token color 2 is the editor background the minimap is filled with.
    const probe = document.createElement("span");
    probe.className = "mtk2";
    probe.hidden = true;
    document.body.appendChild(probe);
    const clearBackground = (image, fromRow, toRow) => {
      const color = getComputedStyle(probe).color.match(/\\d+/g);
      if (!color || color.length !== 3) return;
      const [r, g, b] = color.map(Number);
      const background = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
      const pixels = new Uint32Array(image.data.buffer);
      const end = toRow * image.width;
      for (let i = fromRow * image.width; i < end; i++) {
        if (pixels[i] === background) pixels[i] = 0;
      }
    };

    const canvas2d = CanvasRenderingContext2D.prototype;
    const { putImageData, fillRect } = canvas2d;
    canvas2d.putImageData = function (image, ...rest) {
      if (this.canvas.parentElement?.classList.contains("minimap")) {
        const [, , , top = 0, , height = image.height] = rest;
        clearBackground(image, top, Math.min(top + height, image.height));
      }
      return putImageData.call(this, image, ...rest);
    };
    canvas2d.fillRect = function (x, y, width, height) {
      const { canvas } = this;
      const isRulerBackground =
        canvas.className === "decorationsOverviewRuler" &&
        x === 0 && y === 0 && width >= canvas.width && height >= canvas.height;
      if (isRulerBackground) return this.clearRect(x, y, width, height);
      return fillRect.call(this, x, y, width, height);
    };

    // xterm's rectangle renderer uploads one [x, y, width, height, r, g, b, a] per rectangle, and
    // the first covers the whole terminal with the background. It also wipes the last frame.
    const webgl = WebGL2RenderingContext.prototype;
    const { bufferData } = webgl;
    webgl.bufferData = function (target, data, usage, ...rest) {
      const isTerminalBackground =
        usage === this.DYNAMIC_DRAW && data instanceof Float32Array &&
        data[0] === 0 && data[1] === 0 && data[2] > 0.99 && Math.abs(data[3]) > 0.99 &&
        this.canvas.parentElement?.classList.contains("xterm-screen");
      if (isTerminalBackground) {
        data[7] = 0;
        this.clear(this.COLOR_BUFFER_BIT);
      }
      return bufferData.call(this, target, data, usage, ...rest);
    };

    // VS Code Web is preloaded, so the canvases may already be painted.
    for (const canvas of document.querySelectorAll(
      ".minimap > canvas:not(.minimap-decorations-layer), canvas.decorationsOverviewRuler",
    )) {
      if (canvas.width === 0 || canvas.height === 0) continue;
      const context = canvas.getContext("2d");
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      clearBackground(image, 0, image.height);
      putImageData.call(context, image, 0, 0);
    }
    // A terminal redraws when its input reports the focus state it already has.
    for (const input of document.querySelectorAll(".xterm-helper-textarea")) {
      input.dispatchEvent(new FocusEvent(document.activeElement === input ? "focus" : "blur"));
    }
  };`;

function declareAll(names: readonly string[], value: string): string[] {
  return names.map((name) => `  ${name}: ${value} !important;`);
}

export function buildBrowserEditorGlassCss(palette: BrowserEditorGlassPalette): string {
  return [
    "html, body { background: transparent !important; }",
    `${WORKBENCH} {`,
    "  background-color: transparent !important;",
    ...declareAll(CLEARED_VARIABLES, "transparent"),
    ...declareAll(FLOATING_VARIABLES, palette.overlay),
    ...declareAll(STICKY_VARIABLES, palette.overlay),
    ...declareAll(INPUT_VARIABLES, palette.input),
    ...declareAll(RAISED_VARIABLES, palette.raised),
    `  --vscode-commandCenter-activeBackground: ${palette.rowSelected} !important;`,
    `  --vscode-modernTab-activeBackground: ${palette.rowSelected} !important;`,
    `  --vscode-modernTab-hoverBackground: ${palette.rowHover} !important;`,
    `  --vscode-modernActivityBarItem-hoverBackground: ${palette.rowHover} !important;`,
    `  --vscode-tab-activeBackground: ${palette.activeTab} !important;`,
    `  --vscode-tab-unfocusedActiveBackground: ${palette.inactiveActiveTab} !important;`,
    `  --modern-ui-editor-tab-custom-active-background: ${palette.activeTab} !important;`,
    `  --modern-ui-editor-tab-custom-unfocused-active-background: ${palette.inactiveActiveTab} !important;`,
    "}",
    `${WORKBENCH}, ${WORKBENCH} :is(.part, .title) {`,
    ...declareAll(CLEARED_TAB_VARIABLES, "transparent"),
    "}",
    `${CLEARED_SELECTORS.map((selector) => `${WORKBENCH} ${selector}`).join(",\n")} {`,
    "  background-color: transparent !important;",
    "}",
    // Lists in the parts only: a picker's list keeps the theme's own row colors.
    `${WORKBENCH} .part {`,
    `  --vscode-list-hoverBackground: ${palette.rowHover} !important;`,
    `  --vscode-list-inactiveSelectionBackground: ${palette.rowHover} !important;`,
    `  --vscode-list-activeSelectionBackground: ${palette.rowSelected} !important;`,
    "}",
    // The theme's color is written into these two rules as a literal, not through a variable.
    `${WORKBENCH} .activitybar .action-item.checked .active-item-indicator {`,
    `  background-color: ${palette.rowSelected} !important;`,
    "}",
    `${WORKBENCH} .monaco-editor :is(.current-line-exact, .current-line-exact-margin) {`,
    `  background-color: ${palette.raised} !important;`,
    "}",
    // The focused input element sits under the lines, where VS Code's opaque background hides its
    // focus outline and the browser's own cursor, which stays at the start of the text. VS Code
    // draws the real cursor.
    `${WORKBENCH} .monaco-editor .native-edit-context {`,
    "  outline: none !important;",
    "  caret-color: transparent !important;",
    "}",
    // A comment field marks its cursor line with a dash at its right edge, which means nothing in a
    // field of a few lines.
    `${WORKBENCH} .review-widget canvas.decorationsOverviewRuler { display: none !important; }`,
    // Long lines run on under the minimap, so it stays filled.
    `${WORKBENCH} .monaco-editor .minimap,`,
    `${WORKBENCH} .monaco-tree-sticky-container {`,
    `  background-color: ${palette.overlay} !important;`,
    "}",
    // Settings and similar editors open in a modal over the workbench.
    `${WORKBENCH} .monaco-modal-editor-block .modal-editor-part {`,
    `  background-color: ${palette.overlay} !important;`,
    "}",
  ].join("\n");
}

/**
 * Script run in the guest page. It waits for VS Code's workbench (it boots after `dom-ready`),
 * then adds, updates, or (with no palette) removes the glass style. Pages that are not VS Code
 * are left alone.
 */
export function buildBrowserEditorGlassScript(palette: BrowserEditorGlassPalette | null): string {
  const css = palette ? buildBrowserEditorGlassCss(palette) : null;
  return `(() => {
  const id = ${JSON.stringify(STYLE_ID)};
  const css = ${JSON.stringify(css)};${CLEAR_CANVASES_SCRIPT}
  const apply = () => {
    const existing = document.getElementById(id);
    if (css === null) { existing?.remove(); return true; }
    if (!document.querySelector(".monaco-workbench")) return false;
    const style = existing ?? document.createElement("style");
    style.id = id;
    if (style.textContent !== css) style.textContent = css;
    if (!existing) document.head.appendChild(style);
    clearCanvases();
    return true;
  };
  if (apply()) return;
  const observer = new MutationObserver(() => { if (apply()) observer.disconnect(); });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), 60000);
})();`;
}
