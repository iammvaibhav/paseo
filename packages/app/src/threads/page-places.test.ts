import { describe, expect, it } from "vitest";
import { PagePlaces } from "./page-places";

const anchor = { before: "one ", quote: "two", after: " three" };
const line = (top: number) => ({ left: 10, top, right: 90, bottom: top + 20 });

function openPage() {
  const pages = new PagePlaces();
  const frame = { left: 100, top: -500, right: 900, bottom: 1500 } as DOMRect;
  pages.open({ itemId: "page", title: "Page", frameRect: () => frame });
  return pages;
}

describe("PagePlaces", () => {
  it("knows where a new thread is before the page reports it, and when it gets its id", () => {
    const pages = openPage();
    expect(pages.isPending("page")).toBe(true);
    pages.setSelection("page", { ...anchor, rects: [line(700), line(720)], pointer: null });
    pages.clearSelection();
    expect(pages.find("page", "new", anchor)).toEqual({
      left: 110,
      top: 200,
      right: 190,
      bottom: 240,
    });
    pages.setPlaces("page", { new: line(760) }, [{ ...anchor, id: "new" }]);
    expect(pages.isPending("page")).toBe(false);
    expect(pages.find("page", "dth_1", anchor)?.top).toBe(260);
    pages.setPlaces("page", { dth_1: line(800) }, [{ ...anchor, id: "dth_1" }]);
    expect(pages.find("page", "dth_1", anchor)?.top).toBe(300);
  });

  it("does not take one text for another", () => {
    const pages = openPage();
    pages.setPlaces("page", { a: line(700) }, [{ ...anchor, id: "a" }]);
    expect(pages.find("page", "b", { ...anchor, before: "zero " })).toBeNull();
    expect(pages.find("other", "a", anchor)).toBeNull();
  });
});
