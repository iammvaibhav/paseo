import { describe, expect, test } from "vitest";
import { asksToSwitch, choiceOf, switchCommandOf } from "./switch-command.js";

describe("switchCommandOf", () => {
  test.each([
    ["Switch me back.", { back: true }],
    ["Okay, switch me back please.", { back: true }],
    ["Can you hand me back now?", { back: true }],
    ["Go back to the last agent", { back: true }],
    ["Switch me to Wren.", { name: "Wren" }],
    ["Switch me back to Wren.", { name: "Wren" }],
    ["Hand me off to the Guitar agent, please.", { name: "Guitar" }],
    ["Switch me to that agent.", { name: "that" }],
    ["Switch to the billing agent.", { name: "billing" }],
    ["Switch me back to the old layout and fix the header.", null],
    ["Switch to dark mode.", null],
    ["Take me to the login page.", null],
    ["Go back to the previous version.", null],
    ["Did you switch me to Wren?", null],
  ])("%j", (said, command) => {
    expect(switchCommandOf(said)).toEqual(command);
  });
});

describe("choiceOf", () => {
  const audit = { id: "1", name: "AWS billing audit" };
  const alerts = { id: "2", name: "Billing alerts" };
  test.each([
    ["The audit.", audit],
    ["The second one.", alerts],
    ["Billing.", "unclear"],
    ["Never mind.", null],
    ["Please fix the audit page so that it loads faster", null],
  ])("%j", (said, choice) => {
    expect(choiceOf(said, [audit, alerts])).toEqual(choice);
  });
});

describe("asksToSwitch", () => {
  test.each([
    ["Switch me to the Guitar agent.", true],
    ["Can I talk to the Guitar agent?", true],
    ["I want to go to the AWS billing agent now.", true],
    ["Open the deploy agent.", true],
    ["Bring me back to the agent from before.", true],
    ["Go back to the other one, please.", true],
    ["Wren, please.", true],
    ["Is the Guitar agent still running?", false],
    ["Let the Guitar agent know that I am back.", false],
    ["Tell Guitar to go to the next song.", false],
    ["Ask the deploy agent if it can switch to the new server.", false],
    ["What did Wren say about switching to the new plan?", false],
  ])("%j", (said, asks) => {
    expect(asksToSwitch(said)).toBe(asks);
  });
});
