import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import type { MarkdownSelection } from "@/components/markdown/selection-actions";
import { createStreamingMarkdownSplitter } from "@/components/markdown/streaming";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { quoteInMessage } from "./message-quote";
import { quoteRange } from "./quote-range";

/** As an agent writes: the same words appear in a heading, prose, a list, a table and a quote. */
const MESSAGE = `## The retry loop

The **retry loop** drops the *last* message, see [the queue](https://example.com/queue) and \`drain()\`.
It runs ~~twice~~ three times.

- first the retry loop reads
- then it writes &amp; the retry loop ends

| Part | State |
| --- | --- |
| the retry loop | broken |

Without it the retry loop would hang. 🎉 Done

> the retry loop in a quote

And the retry loop once more.`;

const COMMANDS = `Run \`pnpm dev\` twice:

\`\`\`sh
pnpm dev
\`\`\`

> Then
>
> \`\`\`sh
> pnpm dev
> \`\`\`

\`\`\`sh
pnpm dev --host
\`\`\`

| Step | Command |
| --- | --- |
| one | \`pnpm dev\` |

Done.`;

const TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };

let root: Root;
let container: HTMLDivElement;

beforeAll(() => preloadMarkdownParser());
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** Selected text of a message that the phone shows in one part. */
function selection(text: string, start: number): MarkdownSelection {
  return { text, start, block: null, part: MESSAGE, partStart: 0 };
}

/** Which occurrence of its text the web finds for what was chosen on a phone. */
async function occurrenceOnTheWeb(source: string, selected: MarkdownSelection) {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastApiProvider api={TOAST}>
          <MarkdownRenderer text={source} />
        </ToastApiProvider>
      </QueryClientProvider>,
    ),
  );
  await expect.poll(() => container.textContent).toMatch(/once more|Done\./);
  const anchor = quoteInMessage(source, selected);
  const range = anchor && quoteRange([container], anchor);
  if (!range) throw new Error("The web does not find the passage");
  const before = document.createRange();
  before.setStart(container, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const text = squash(range.toString());
  expect(text).toBe(squash(selected.text));
  return squash(before.toString()).split(text).length;
}

const squash = (text: string) => text.replace(/\s+/g, "");

// `start` counts from the start of the text view the phone shows the passage in: a table and a quote
// have their own, and the text after them starts a new one.
it.each([
  ["a heading", "retry loop", 4, 1],
  ["bold text", "retry loop", 19, 2],
  ["a passage across a link and code", "the queue and drain()", 60, 1],
  ["struck-out text", "twice three", 97, 1],
  ["the first item", "retry loop", 128, 3],
  ["the second item", "retry loop", 169, 4],
  ["the text after the table", "retry loop", 15, 6],
  ["a quote", "retry loop in", 4, 1],
  ["the text after the quote", "retry loop", 8, 8],
  ["an emoji", "🎉 Done", 38, 1],
])("finds a phone's selection on the web in %s", async (_place, text, start, occurrence) => {
  expect(await occurrenceOnTheWeb(MESSAGE, selection(text, start))).toBe(occurrence);
});

// `block` counts the equal blocks above. The inline command in the text is an occurrence too.
it.each([
  ["a code block", "pnpm dev\n", 0, 2],
  ["an equal code block in a quote", "pnpm dev\n", 1, 3],
  ["a code block that starts like another", "pnpm dev --host\n", 0, 1],
  ["a table", "Step\tCommand\none\tpnpm dev\n", 0, 1],
])("finds a whole block on the web: %s", async (_place, text, block, occurrence) => {
  const selected = { text, start: block, block, part: COMMANDS, partStart: 0 };
  expect(await occurrenceOnTheWeb(COMMANDS, selected)).toBe(occurrence);
});

// While the agent writes, the phone shows the finished blocks and the last one in two views.
it.each([
  ["the finished part", 0, "retry loop", 4, 1],
  ["the last block", 1, "retry loop", 8, 8],
])(
  "finds a selection in a message that is being written: %s",
  async (_p, index, text, start, n) => {
    const { head, tail } = createStreamingMarkdownSplitter()(MESSAGE, { streaming: true, fenceLanguages: [] });
    const parts = [...head.map((part) => part.text), tail!.text];
    const partStart = parts.slice(0, index).join("").length;
    expect(parts).toHaveLength(2);
    const selected = { text, start, block: null, part: parts[index]!, partStart };
    expect(await occurrenceOnTheWeb(MESSAGE, selected)).toBe(n);
  },
);

it("cuts the quote of a block that is longer than a host takes", () => {
  const code = "x = 1\n".repeat(5000);
  const source = `Before\n\n\`\`\`\n${code}\`\`\`\n\nAfter`;
  const anchor = quoteInMessage(source, {
    text: code,
    start: 0,
    block: 0,
    part: source,
    partStart: 0,
  });
  expect(anchor?.quote).toHaveLength(20_000);
  expect(anchor).toMatchObject({ before: "Before\n", after: "" });
});

it("keeps text it cannot place, without its surroundings", () => {
  expect(quoteInMessage(MESSAGE, selection(" → \uFFFC", 3))).toEqual({ quote: "→" });
  expect(quoteInMessage(MESSAGE, selection("not there", 3))).toEqual({ quote: "not there" });
  expect(quoteInMessage(MESSAGE, selection("\uFFFC ", 3))).toBeNull();
});
