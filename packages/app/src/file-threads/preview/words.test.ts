import { describe, expect, it } from "vitest";
import {
  alignPreview,
  findSelection,
  linesOfWords,
  sourceWords,
  wordsOf,
  wordsOfLines,
} from "./words";

const SOURCE = `---
owner: ops
---
# Rollout plan

Ship **two** hosts on [Monday](https://example.com/on/monday), then
the rest of the hosts.

| Host | Day |
| ---- | --- |
| dev  | Monday |

- Ship the rest
- Ship the app
`;
/** What the preview shows, in order. "Copy" is a button the source does not have. */
const SHOWN = wordsOf(
  "owner ops Rollout plan Ship two hosts on Monday, then the rest of the hosts. Copy Host Day dev Monday Ship the rest Ship the app",
);
const words = sourceWords(SOURCE);

describe("alignPreview", () => {
  const lines = alignPreview(words, SHOWN)!;
  const linesOf = (first: string, last: string) =>
    linesOfWords(lines, SHOWN.indexOf(first), SHOWN.lastIndexOf(last));

  it("gives every shown word its source line", () => {
    expect(linesOf("Rollout", "plan")).toEqual({ startLine: 4, endLine: 4 });
    expect(linesOf("two", "of")).toEqual({ startLine: 6, endLine: 7 });
    expect(linesOf("dev", "app")).toEqual({ startLine: 11, endLine: 14 });
    expect(linesOf("Copy", "Copy")).toEqual({ startLine: 7, endLine: 7 });
  });

  it("finds the shown words of source lines, or the text before lines that show none", () => {
    const shown = (startLine: number, endLine: number) => {
      const found = wordsOfLines(lines, { startLine, endLine });
      return found && SHOWN.slice(found.first, found.last + 1).join(" ");
    };
    expect(shown(6, 6)).toBe("Ship two hosts on Monday then");
    expect(shown(13, 13)).toBe("Ship the rest");
    expect(shown(8, 8)).toBe("hosts");
  });
});

describe("findSelection", () => {
  it("finds selected text across formatting, and the nearest of equal passages", () => {
    expect(findSelection(words, "two hosts on Monday, then\nthe rest", 0)).toEqual({
      startLine: 6,
      endLine: 7,
    });
    expect(findSelection(words, "Ship the", 0.8)).toEqual({ startLine: 13, endLine: 13 });
    expect(findSelection(words, "Ship the", 1)).toEqual({ startLine: 14, endLine: 14 });
    expect(findSelection(words, "nowhere", 0)).toBeNull();
  });
});
