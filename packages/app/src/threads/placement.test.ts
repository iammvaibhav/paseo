import { describe, expect, it } from "vitest";
import {
  MARGIN_BOX_WIDTH,
  MARK_LANE,
  placeStartButton,
  resolveBoxPlacement,
  spreadMarks,
  type Box,
} from "./placement";

const column = (chatWidth: number, width = 760) => ({
  left: (chatWidth - width) / 2,
  right: (chatWidth + width) / 2,
});

describe("resolveBoxPlacement", () => {
  const place = (chatWidth: number, width?: number) =>
    resolveBoxPlacement({
      chat: { left: 0, right: chatWidth },
      column: column(chatWidth, width),
      gutter: 16,
    });

  it("moves nothing when the margin is wide enough", () => {
    expect(place(1600)).toEqual({ kind: "margin", left: 1180 + MARK_LANE, shift: 0 });
  });

  it("moves the chat by exactly what is missing, and the box ends inside", () => {
    const placed = place(1200);
    expect(placed).toMatchObject({ kind: "margin", shift: 164 });
    if (placed.kind !== "margin") return;
    expect(placed.left).toBe(980 - 164 + MARK_LANE);
    expect(placed.left + MARGIN_BOX_WIDTH).toBeLessThanOrEqual(1200);
  });

  it("goes under the text rather than squeezing the lines", () => {
    // The last width that fits: column, gutter, lane, box and edge.
    const least = 760 + 16 + MARK_LANE + MARGIN_BOX_WIDTH + 12;
    expect(place(least).kind).toBe("margin");
    expect(place(least - 1).kind).toBe("text");
    expect(place(900, 868).kind).toBe("text");
  });
});

describe("placeStartButton", () => {
  const chat: Box = { left: 0, top: 100, right: 1000, bottom: 700 };
  const size = { width: 110, height: 28 };
  const line = (top: number, left = 200, right = 600): Box => ({
    left,
    top,
    right,
    bottom: top + 20,
  });
  const overlaps = (at: { left: number; top: number }, box: Box) =>
    at.left < box.right &&
    at.left + size.width > box.left &&
    at.top < box.bottom &&
    at.top + size.height > box.top;

  it.each([
    ["dragged down", [line(300), line(324, 200, 420)], { x: 420, y: 340 }],
    ["dragged up", [line(300, 350), line(324)], { x: 350, y: 305 }],
    ["pointer below the text", [line(300)], { x: 560, y: 340 }],
    ["at the bottom of the chat", [line(675)], { x: 600, y: 690 }],
    ["at the right edge", [line(300, 800, 995)], { x: 995, y: 325 }],
  ])("covers neither the selection nor the pointer: %s", (_name, selection, pointer) => {
    const at = placeStartButton({ selection, size, pointer, boxes: [], chat });
    expect(at).not.toBeNull();
    for (const box of selection) expect(overlaps(at!, box)).toBe(false);
    expect(
      overlaps(at!, { left: pointer.x, right: pointer.x, top: pointer.y, bottom: pointer.y }),
    ).toBe(false);
    expect(at!.left + size.width).toBeLessThanOrEqual(chat.right);
  });

  it("is gone when the selection is out of view", () => {
    const at = (top: number) =>
      placeStartButton({ selection: [line(top)], size, pointer: null, boxes: [], chat });
    expect(at(20)).toBeNull();
    expect(at(900)).toBeNull();
  });

  it.each([
    ["beside the text", { left: 632, top: 200, right: 972, bottom: 500 }],
    ["over the text, under its end", { left: 300, top: 330, right: 720, bottom: 600 }],
    ["over the text, above and under it", { left: 300, top: 110, right: 720, bottom: 298 }],
  ])("does not stand on an open thread %s", (_name, box) => {
    const selection = [line(300)];
    const at = placeStartButton({
      selection,
      size,
      pointer: { x: 598, y: 310 },
      boxes: [box],
      chat,
    });
    expect(at).not.toBeNull();
    expect(overlaps(at!, box)).toBe(false);
  });
});

describe("spreadMarks", () => {
  it("keeps marks of the same line apart", () => {
    const spread = spreadMarks(
      new Map([
        ["b", 104],
        ["a", 100],
        ["c", 300],
      ]),
      22,
    );
    expect([...spread]).toEqual([
      ["a", 100],
      ["b", 122],
      ["c", 300],
    ]);
  });
});
