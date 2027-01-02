import { describe, expect, it } from "vitest";
import {
  closestBox,
  easePan,
  fadeBelow,
  hidesPushedBox,
  liftOf,
  MARGIN_GAP,
  panToShow,
  reachOf,
  readingLine,
  stackBoxes,
  type MarginBox,
} from "./margin";

const box = (key: string, top: number | null, height = 200, left = 0): MarginBox => ({
  key,
  anchor: top === null ? null : { top, left },
  height,
});
const stack = (boxes: MarginBox[], key: string | null, lift = 0) =>
  Object.fromEntries(stackBoxes(boxes, { key, lift }));

describe("stackBoxes", () => {
  it("leaves every box beside its text when there is room", () => {
    expect(stack([box("a", 100), box("b", 400), box("c", 900)], "b")).toEqual({
      a: 100,
      b: 400,
      c: 900,
    });
  });

  it("keeps the active box beside its text and pushes the others away in text order", () => {
    const boxes = [box("c", 440), box("a", 400), box("b", 420), box("d", 1000)];
    expect(stack(boxes, "b")).toEqual({
      a: 420 - MARGIN_GAP - 200,
      b: 420,
      c: 420 + 200 + MARGIN_GAP,
      d: 1000,
    });
    expect(stack(boxes, "a")).toEqual({
      a: 400,
      b: 400 + 208,
      c: 400 + 2 * 208,
      d: 400 + 3 * 208,
    });
  });

  it("lets the others slide back when one goes", () => {
    const boxes = [box("a", 400), box("b", 420), box("c", 440)];
    expect(stack(boxes, "a").c).toBe(816);
    expect(stack([boxes[0]!, boxes[2]!], "a").c).toBe(608);
    expect(stack([boxes[2]!], "c").c).toBe(440);
  });

  it("orders texts on one line, and leaves out a box whose text is not in the document", () => {
    const boxes = [box("right", 400, 100, 300), box("left", 400, 100, 20), box("away", null)];
    expect(stack(boxes, "left")).toEqual({ left: 400, right: 508 });
    expect(stack(boxes, null)).toEqual({ left: 400, right: 508 });
    expect(stack([box("away", null)], "away")).toEqual({});
  });
});

describe("reachOf", () => {
  it("is nothing while the boxes are inside the chat", () => {
    const boxes = [box("a", 100), box("b", 400)];
    expect(reachOf(boxes, stackBoxes(boxes, { key: "a", lift: 0 }), 1000)).toEqual({
      up: 0,
      down: 0,
    });
  });
  it("reaches the first and the last box past the ends of the chat", () => {
    const boxes = [box("a", 300), box("b", 300), box("c", 300), box("away", null)];
    expect(reachOf(boxes, stackBoxes(boxes, { key: "b", lift: 0 }), 600)).toEqual({
      up: 0,
      down: 300 + 2 * 208 - 600,
    });
    expect(reachOf(boxes, stackBoxes(boxes, { key: "c", lift: 0 }), 600)).toEqual({
      up: 300 - 2 * 208 - MARGIN_GAP,
      down: 0,
    });
  });
});

describe("hidesPushedBox", () => {
  const boxes = [box("far", 50), box("a", 1000), box("b", 1010), box("c", 1020)];
  it("counts the boxes that gave way, not those beside their own text", () => {
    expect(hidesPushedBox(boxes, { key: "a", lift: 0 }, 900)).toBe(false);
    expect(hidesPushedBox(boxes, { key: "c", lift: 0 }, 900)).toBe(true);
    expect(hidesPushedBox(boxes, { key: "c", lift: 0 }, 500)).toBe(false);
    expect(hidesPushedBox(boxes, { key: "c", lift: 200 }, 500)).toBe(true);
  });
});

describe("fadeBelow", () => {
  it("fades only a box that the window's end cuts", () => {
    const boxes = [box("a", 100), box("b", 400), box("c", 700)];
    const tops = stackBoxes(boxes, { key: "a", lift: 0 });
    expect(fadeBelow(boxes, tops, 608, 40)).toBe(0);
    expect(fadeBelow(boxes, tops, 580, 40)).toBe(20);
    expect(fadeBelow(boxes, tops, 450, 40)).toBe(40);
  });
});

describe("panToShow", () => {
  const view = { scrollTop: 1000, viewHeight: 800 };
  it("moves a box only as far as it takes to show all of it", () => {
    expect(panToShow({ top: 1200, height: 200 }, 0, view)).toBe(0);
    expect(panToShow({ top: 1700, height: 200 }, 0, view)).toBe(108);
    expect(panToShow({ top: 1700, height: 200 }, 300, view)).toBe(300);
    expect(panToShow({ top: 900, height: 200 }, 0, view)).toBe(-108);
    expect(panToShow({ top: 1100, height: 900 }, 0, view)).toBe(92);
  });
  it("goes away as the chat scrolls, either way", () => {
    expect(easePan(100, -30)).toBe(70);
    expect(easePan(-100, 30)).toBe(-70);
    expect(easePan(100, 200)).toBeCloseTo(0);
  });
});

describe("readingLine", () => {
  const view = { viewHeight: 800, contentHeight: 5000 };
  it("passes the whole chat, always downwards, as it scrolls", () => {
    const lines = Array.from({ length: 4201 }, (_, scrollTop) =>
      readingLine({ ...view, scrollTop }),
    );
    expect(lines[0]).toBe(0);
    expect(lines.at(-1)).toBe(5000);
    expect(lines.every((line, index) => index === 0 || line > lines[index - 1]!)).toBe(true);
  });
  it("is at the end of a chat that does not scroll", () => {
    expect(readingLine({ scrollTop: 0, viewHeight: 800, contentHeight: 800 })).toBe(800);
  });
});

describe("closestBox", () => {
  it("does not switch between texts that are about as close", () => {
    const boxes = [box("a", 100), box("b", 200), box("away", null)];
    expect(closestBox(boxes, 153, null)).toBe("b");
    expect(closestBox(boxes, 153, "a")).toBe("a");
    expect(closestBox(boxes, 156, "a")).toBe("b");
  });
  it("comes to each of three lines under each other", () => {
    const boxes = [box("a", 100), box("b", 121), box("c", 142)];
    let current: string | null = null;
    const seen = new Set<string | null>();
    for (let line = 80; line < 160; line += 1) {
      current = closestBox(boxes, line, current);
      seen.add(current);
    }
    expect([...seen]).toEqual(["a", "b", "c"]);
    expect(closestBox([box("away", null)], 0, "away")).toBeNull();
  });
});

describe("liftOf", () => {
  const view = { scrollTop: 1000, viewHeight: 800, contentHeight: 5000 };
  it("is nothing where the box fits beside its text", () => {
    expect(liftOf(box("a", 1200), view)).toBe(0);
    // Nothing waits at the edge for a text that is out of view.
    expect(liftOf(box("a", 900), view)).toBe(0);
    expect(liftOf(box("a", 1900), view)).toBe(0);
  });
  it("keeps the whole box in the window, but never past its top", () => {
    expect(liftOf(box("a", 1700), view)).toBe(108);
    expect(liftOf(box("a", 1100, 900), view)).toBe(92);
  });
  it("keeps the box inside the chat's end", () => {
    expect(liftOf(box("a", 4950), { ...view, scrollTop: 4200 })).toBe(158);
    expect(liftOf(box("a", 4950), view)).toBe(158);
  });
});
