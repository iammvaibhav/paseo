import { expect, it } from "vitest";
import { parsePageFrameMessage } from "@getpaseo/protocol/page/kit";
import { promptLabel, threadKey, threadPrompt, useThreadPrompts } from "./quick-prompts";

const press = {
  key: "d",
  isTrusted: true,
  defaultPrevented: false,
  isComposing: false,
  repeat: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
};

it("only plain, trusted first presses can send on a selection", () => {
  for (const key of ["e", "p", "d"]) expect(threadKey({ ...press, key }, "other")).toBe(key);
  for (const flag of [
    "repeat",
    "isComposing",
    "defaultPrevented",
    "ctrlKey",
    "metaKey",
    "altKey",
    "shiftKey",
  ]) {
    expect(threadKey({ ...press, [flag]: true }, "other")).toBeUndefined();
  }
  expect(threadKey({ ...press, isTrusted: false }, "other")).toBeUndefined();
  expect(threadKey({ ...press, key: "Tab" }, "other")).toBeUndefined();
  for (const scope of [
    "terminal",
    "editable",
    "message-input",
    "thread-input",
    "command-center",
    "browser",
  ] as const) {
    expect(threadKey(press, scope)).toBeUndefined();
  }
});

it("uses the edited question, resets on blank, and only shortens whole prompts", () => {
  const { save } = useThreadPrompts.getState();
  expect(threadPrompt("d")).toBe("Let's do it.");
  const original = threadPrompt("e");
  save("e", "  Why now?  ");
  expect(threadPrompt("e")).toBe("Why now?");
  expect(promptLabel("Why now?")).toBe("Explain");
  expect(promptLabel("Why now? More details.")).toBeUndefined();
  save("e", " ");
  expect(threadPrompt("e")).toBe(original);
});

it("accepts only a known letter with a nonempty page selection, never a page-supplied prompt", () => {
  const message = {
    source: "paseo-page",
    type: "thread-key",
    letter: "p",
    key: "frame",
    selection: { quote: "claim" },
  };
  expect(parsePageFrameMessage({ ...message, body: "other" })).toEqual({
    ...message,
    selection: { quote: "claim", before: "", after: "", pointer: null, rects: [] },
  });
  expect(parsePageFrameMessage({ ...message, selection: { quote: " " } })).toBeNull();
  expect(parsePageFrameMessage({ ...message, letter: "x" })).toBeNull();
});
