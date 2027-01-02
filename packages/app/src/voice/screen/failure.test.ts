import { expect, it } from "vitest";
import { screenException } from "./failure";

it("retains the Hermes failure and bundle offset, not speech, names or paths", () => {
  const error = new TypeError("private.toSorted is not a function (it is undefined)");
  error.stack = `${error.message}\n    at private (address at /private/main.jsbundle:1:192837)`;
  expect(screenException("screen", error)).toEqual({
    stage: "screen",
    error: "TypeError",
    reason: "not a function",
    method: "toSorted",
    line: 1,
    column: 192837,
  });
});

it("does not forward arbitrary error names, messages or thrown values", () => {
  const error = new Error("private.host is not connected");
  error.name = "private";
  error.stack = "private";
  expect(screenException("start_voice", error)).toEqual({
    stage: "start_voice",
    error: "Error",
    reason: "disconnected",
  });
  expect(screenException("screen", "private")).toEqual({ stage: "screen", error: "NonError" });
});
