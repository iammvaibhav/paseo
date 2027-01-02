import { expect, it } from "vitest";
import { threadToOpen } from "./thread-turns";

it("opens the most recent thread of a text, then the next with every click", () => {
  const found = ["old", "middle", "new"];
  const after = (active: string | null) => threadToOpen(found, (id) => id === active);
  expect([after(null), after("new"), after("middle"), after("old")]).toEqual([
    "new",
    "middle",
    "old",
    "new",
  ]);
  expect(threadToOpen(["only"], () => true)).toBeNull();
  expect(threadToOpen(["only"], () => false)).toBe("only");
  expect(threadToOpen([], () => false)).toBeNull();
});
