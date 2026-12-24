import { describe, expect, it } from "vitest";
import { placeAnchor, withContext } from "./placement.js";

const FILE = ["function a() {", "  return 1;", "}", "", "function b() {", "  return 1;", "}"];
const text = (lines: string[]) => lines.join("\n");
const anchorAt = (line: number, end = line) =>
  withContext(
    { quote: text(FILE.slice(line - 1, end)), startLine: line, endLine: end },
    text(FILE),
  );

describe("placeAnchor", () => {
  it.each([
    ["unchanged", anchorAt(5), FILE, { startLine: 5, endLine: 5, outdated: false }],
    [
      "lines added above",
      anchorAt(5, 6),
      ["// one", "// two", ...FILE],
      { startLine: 7, endLine: 8, outdated: false },
    ],
    [
      "equal lines are told apart by what surrounds them",
      anchorAt(6),
      ["// new", "", ...FILE],
      { startLine: 8, endLine: 8, outdated: false },
    ],
    [
      "re-indented",
      anchorAt(2),
      ["{", "  function a() {", "      return 1;", "  }", "}"],
      { startLine: 3, endLine: 3, outdated: false },
    ],
    [
      "the commented line was edited",
      anchorAt(5),
      FILE.map((line) => line.replace("b()", "c()")),
      { startLine: 5, endLine: 5, outdated: true },
    ],
    [
      "a brace elsewhere is not the commented brace",
      anchorAt(3),
      ["const x = {", "  y: 1,", "}"],
      { startLine: 3, endLine: 3, outdated: true },
    ],
    [
      "an edited line that also moved is shown where it went",
      anchorAt(5),
      ["// new", ...FILE.map((line) => line.replace("b()", "c()"))],
      { startLine: 6, endLine: 6, outdated: true },
    ],
    ["the file got shorter", anchorAt(6), ["gone"], { startLine: 1, endLine: 1, outdated: true }],
  ])("%s", (_name, anchor, lines, expected) => {
    expect(placeAnchor(anchor, text(lines))).toEqual(expected);
  });

  it("places a comment on a blank line, a part of a line and a CRLF file", () => {
    const blank = withContext({ quote: "\n", startLine: 4, endLine: 4 }, text(FILE));
    expect(placeAnchor(blank, text(["// new", ...FILE]))).toMatchObject({
      startLine: 5,
      outdated: false,
    });
    const part = { quote: "function b", startLine: 9, endLine: 9 };
    expect(placeAnchor(part, text(FILE))).toMatchObject({ startLine: 5, outdated: false });
    expect(placeAnchor(anchorAt(5, 6), FILE.join("\r\n"))).toMatchObject({
      startLine: 5,
      endLine: 6,
      outdated: false,
    });
  });
});
