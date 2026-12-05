import { describe, expect, it } from "vitest";
import { formatThinkingLabel } from "./thinking-label";

const OPTIONS = [
  { id: "auto", label: "Auto" },
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
];

describe("formatThinkingLabel", () => {
  it("names the level auto picked after the selection", () => {
    expect(
      formatThinkingLabel({
        options: OPTIONS,
        selectedId: "auto",
        resolvedId: "high",
        fallback: "",
      }),
    ).toBe("Auto (High)");
  });

  it("shows a picked level the model does not list by its id", () => {
    expect(
      formatThinkingLabel({
        options: OPTIONS,
        selectedId: "auto",
        resolvedId: "xhigh",
        fallback: "",
      }),
    ).toBe("Auto (Xhigh)");
  });

  it("shows only the selection before a turn has picked a level", () => {
    expect(
      formatThinkingLabel({ options: OPTIONS, selectedId: "auto", resolvedId: null, fallback: "" }),
    ).toBe("Auto");
  });
});
