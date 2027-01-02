import { describe, expect, it } from "vitest";
import { resolvePullRequestContentState } from "./state";

describe("pull request panel", () => {
  it("resolves a manually opened panel without a pull request to the empty state", () => {
    expect(resolvePullRequestContentState({ data: null, error: null, isLoading: false })).toBe(
      "empty",
    );
  });
});
