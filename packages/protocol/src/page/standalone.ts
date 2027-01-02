import { buildPageDocument, buildPageKitTheme, PAGE_HOST_SOURCE } from "./kit.js";
import { PAGE_PREVIEW_THEMES } from "./theme.js";

const KIT_SCRIPT_START = '<script id="paseo-kit-script">';
const SCRIPT_END = "</script>";

/**
 * Stands in for the Paseo frame the kit talks to: follows the system's light and dark, and opens
 * what the page passes to `window.open`. That goes through a link, because a site that frames the
 * page may open its links but not let it open windows.
 */
function hostScript(): string {
  const themes = {
    dark: buildPageKitTheme(PAGE_PREVIEW_THEMES.dark),
    light: buildPageKitTheme(PAGE_PREVIEW_THEMES.light),
  };
  // `<` could end the script element from inside a string.
  const json = JSON.stringify(themes).replace(/</g, "\\u003c");
  return `<script>(function(){
  var themes = ${json};
  var dark = matchMedia("(prefers-color-scheme: dark)");
  function follow(){
    window.__paseoPageReceive({ source: ${JSON.stringify(PAGE_HOST_SOURCE)}, type: "theme", theme: dark.matches ? themes.dark : themes.light });
  }
  dark.addEventListener("change", follow);
  follow();
  window.open = window.paseo.open = function(url){
    var link = document.createElement("a");
    link.href = String(url);
    link.target = "_blank";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    return null;
  };
})()</script><style>html{background:var(--paseo-background)}</style>`;
}

/** An agent's page as a document that runs outside Paseo, with the kit in it. */
export function buildStandalonePage(html: string): string {
  const theme = buildPageKitTheme(PAGE_PREVIEW_THEMES.light);
  const page = buildPageDocument({ html, theme, bridge: "iframe", scrolls: true });
  const kitEnd = page.indexOf(SCRIPT_END, page.indexOf(KIT_SCRIPT_START)) + SCRIPT_END.length;
  return page.slice(0, kitEnd) + hostScript() + page.slice(kitEnd);
}
