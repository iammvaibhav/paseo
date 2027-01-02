import { describe, expect, it } from "vitest";
import type { CheckoutStatusPayload } from "@/git/use-status-query";
import { buildVsCodeDiffRequest, type VsCodeDiffInput } from "./use-vscode-diff";

const file = { isNew: false, isDeleted: false, additions: 1, deletions: 0 };
const INPUT: VsCodeDiffInput = {
  cwd: "/repo/packages/app",
  status: { isGit: true, repoRoot: "/repo" } as CheckoutStatusPayload,
  comparison: "all",
  baseRef: "main",
  baseLabel: "main",
  comparisonBaseSha: "abc123",
  files: [
    { ...file, path: "src/new.ts", oldPath: "src/old.ts" },
    { ...file, path: "src/a.ts" },
  ],
};

describe("buildVsCodeDiffRequest", () => {
  it("compares with the commit the pane's diff came from, in the row's repository", () => {
    expect(buildVsCodeDiffRequest(INPUT, "src/new.ts")).toEqual({
      path: "/repo/src/new.ts",
      diff: {
        comparison: "all",
        baseRef: "abc123",
        baseLabel: "main",
        repo: "/repo",
        oldPath: "src/old.ts",
      },
    });
  });

  it("falls back to the base ref on a host that does not name the commit", () => {
    const { diff } = buildVsCodeDiffRequest({ ...INPUT, comparisonBaseSha: null }, "src/a.ts");
    expect(diff).toEqual(expect.objectContaining({ baseRef: "main", oldPath: null }));
  });

  it("compares uncommitted changes with HEAD", () => {
    const { diff } = buildVsCodeDiffRequest({ ...INPUT, comparison: "uncommitted" }, "src/a.ts");
    expect(diff).toEqual(
      expect.objectContaining({ comparison: "uncommitted", baseRef: null, baseLabel: "HEAD" }),
    );
  });
});
