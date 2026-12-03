import { Parser } from "htmlparser2";

/** Subtrees a reader never sees as text: code, styling, templates and drawings. */
const SKIPPED_TAGS: Record<string, true> = {
  canvas: true,
  head: true,
  iframe: true,
  noscript: true,
  object: true,
  script: true,
  style: true,
  svg: true,
  template: true,
};

/** Tags that start a line of their own. */
const BLOCK_TAGS: Record<string, true> = {
  address: true,
  article: true,
  aside: true,
  blockquote: true,
  br: true,
  button: true,
  dd: true,
  details: true,
  div: true,
  dl: true,
  dt: true,
  fieldset: true,
  figcaption: true,
  figure: true,
  footer: true,
  form: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  header: true,
  hr: true,
  label: true,
  legend: true,
  li: true,
  main: true,
  nav: true,
  ol: true,
  option: true,
  p: true,
  pre: true,
  section: true,
  summary: true,
  table: true,
  tbody: true,
  tfoot: true,
  thead: true,
  tr: true,
  ul: true,
};

/**
 * The text a reader sees in a page's markup, one block per line: list items start with
 * "- ", table cells are joined with " | ", and images give their alt text. Text that a
 * script builds at runtime (charts, data-driven tables) is not in the markup, so it is not
 * here either.
 */
export function pageText(html: string): string {
  const lines: string[] = [];
  let line = "";
  let skipDepth = 0;
  let preDepth = 0;
  let cellIndex = 0;

  const flush = () => {
    const text = line.replace(/\s+/g, " ").trim();
    if (text) lines.push(text);
    line = "";
  };

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (skipDepth > 0 || SKIPPED_TAGS[name]) {
          skipDepth++;
          return;
        }
        if (BLOCK_TAGS[name]) flush();
        if (name === "pre") preDepth++;
        else if (name === "tr") cellIndex = 0;
        else if (name === "td" || name === "th") {
          if (cellIndex > 0) line += " | ";
          cellIndex++;
        } else if (name === "li") line += "- ";
        else if (name === "img" && attribs.alt?.trim()) line += ` [Image: ${attribs.alt.trim()}] `;
      },
      ontext(text) {
        if (skipDepth > 0) return;
        if (preDepth === 0) {
          line += text;
          return;
        }
        // Keep the lines of preformatted text (diagram sources, code) apart.
        const parts = text.split("\n");
        line += parts[0];
        for (const part of parts.slice(1)) {
          flush();
          line += part;
        }
      },
      onclosetag(name) {
        if (skipDepth > 0) {
          skipDepth--;
          return;
        }
        if (name === "pre") preDepth = Math.max(0, preDepth - 1);
        if (BLOCK_TAGS[name]) flush();
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  flush();
  return lines.join("\n");
}
