import { expect, test } from "vitest";
import { pageAction } from "./save-page.js";

const page = (version: string, minute: number) => ({
  name: "plan.html",
  title: "Plan",
  version,
  shownAt: `2026-12-25T10:0${minute}:00.000Z`,
  document: () => "",
});
const saved = { version: "b", shownAt: "2026-12-25T10:05:00.000Z" };

test("a page is saved once, and only a newer version offers an update", () => {
  expect(pageAction(page("b", 5), undefined)).toBe("save");
  expect(pageAction(page("b", 5), saved)).toBe("open");
  expect(pageAction(page("c", 9), saved)).toBe("update");
  expect(pageAction(page("a", 1), saved)).toBe("open");
});

test("the same content shown again later is not an update", () => {
  expect(pageAction(page("b", 9), saved)).toBe("open");
});
