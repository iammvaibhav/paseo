const PADDING =
  '<style id="page-padding">html body{padding:32px clamp(16px,4vw,48px) 48px}</style>';

const SCRIPT = /<script\b[\s\S]*?<\/script\s*>/gi;
const STYLE = /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi;
const BODY_TAG = /<body\b[^>]*>/gi;
const PRINT_RULES = /@media\s+print[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi;
/** `body`, `html body`, `body.dark`, but not `body p` or `body::before`. */
const BODY_SELECTOR = /(?:^|[\s>])body(?![\w-])(?![^\s>+~]*::)[^\s>+~]*$/i;
const SETS_PADDING = /(?:^|[;"'\s])padding(?:-[a-z-]+)?\s*:/i;
/** Tailwind's padding classes, as in `<body class="p-8">`. */
const PADDING_CLASS = /\sclass\s*=\s*["'](?:[^"']*\s)?p[xytrblse]?-/i;
/** Sized to the window, such as a map or slides: padding around it would add a scrollbar. */
const FILLS_WINDOW = /(?<![\w-])(?:height|width)\s*:[^;}"']*\b100[dsl]?v[hw]\b/i;
const FULL_HEIGHT = /(?<![\w-])height\s*:\s*100%/i;

/**
 * A page from a chat has the chat's margins around it, and Paseo's kit sets its own to 0. On its own
 * it needs some, unless it brings its own body padding (0 included) or fills the window.
 */
export function withPagePadding(html: string): string {
  if (html.includes('id="page-padding"') || hasOwnLayout(html)) return html;
  const end = html.lastIndexOf("</body>");
  return end < 0 ? html + PADDING : html.slice(0, end) + PADDING + html.slice(end);
}

function hasOwnLayout(html: string): boolean {
  const markup = html.replace(SCRIPT, "");
  const css = [...markup.matchAll(STYLE)]
    .filter(([, attributes]) => !attributes.includes('id="paseo-kit"'))
    .map(([, , text]) => text)
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(PRINT_RULES, "");
  const elements = markup.replace(STYLE, "");
  if (FILLS_WINDOW.test(css) || FILLS_WINDOW.test(inlineStyles(elements))) return true;
  const tags = elements.match(BODY_TAG) ?? [];
  if (tags.some((tag) => SETS_PADDING.test(inlineStyles(tag)) || PADDING_CLASS.test(tag))) {
    return true;
  }
  return [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].some(
    ([, selectors, rules]) =>
      selectors.split(",").some((selector) => BODY_SELECTOR.test(selector.trim())) &&
      (SETS_PADDING.test(rules) || FULL_HEIGHT.test(rules)),
  );
}

function inlineStyles(markup: string): string {
  return [...markup.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map(([, double, single]) => double ?? single)
    .join(";");
}
