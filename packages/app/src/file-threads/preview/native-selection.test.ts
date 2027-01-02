import { describe, expect, it } from "vitest";
import { linesOfSelection } from "./native-selection";

const SOURCE = `---
owner: ops
---
# Rollout

Ship the hosts on [Monday](https://example.com/ship/the/hosts).

\`\`\`sh
deploy --hosts all
\`\`\`

| Host | State |
| --- | --- |
| prod | ship the hosts |

\`\`\`sh
deploy --hosts all
\`\`\`

Then ship the hosts again.
`;
const BODY = SOURCE.slice(SOURCE.indexOf("# Rollout"));
const inBody = { part: BODY, partStart: 0 };

describe("linesOfSelection", () => {
  it("finds text in the view it was selected in", () => {
    expect(
      linesOfSelection(SOURCE, { text: "Ship the hosts", start: 8, block: null, ...inBody }),
    ).toEqual({ startLine: 6, endLine: 6 });
    expect(
      linesOfSelection(SOURCE, { text: "ship the hosts", start: 5, block: null, ...inBody }),
    ).toEqual({ startLine: 20, endLine: 20 });
  });

  it("finds a whole table, and the right one of two equal code blocks", () => {
    const code = { text: "deploy --hosts all\n", ...inBody };
    expect(linesOfSelection(SOURCE, { ...code, start: 0, block: 0 })).toEqual({
      startLine: 9,
      endLine: 9,
    });
    expect(linesOfSelection(SOURCE, { ...code, start: 1, block: 1 })).toEqual({
      startLine: 17,
      endLine: 17,
    });
    const table = { text: "Host\tState\nprod\tship the hosts\n", start: 0, block: 0, ...inBody };
    expect(linesOfSelection(SOURCE, table)).toEqual({ startLine: 12, endLine: 14 });
  });

  it("finds nothing for text the document does not have", () => {
    const selected = { text: "nowhere", start: 0, block: null, ...inBody };
    expect(linesOfSelection(SOURCE, selected)).toBeNull();
  });
});
