import { describe, expect, test } from "vitest";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import {
  OLDER_THOUGHT_CHARS,
  RECENT_THOUGHT_CHARS,
  readTranscriptPage,
  type PageReader,
} from "./context.js";

const AGENT_ID = "agent-1";
const PAGE_ID = "pg_0123456789abcdef01234567";

function timeline(items: AgentTimelineItem[]) {
  return {
    fetchTimeline: async () => ({ rows: items.map((item) => ({ item })), hasOlder: false }),
  };
}

function showPage(callId: string, name: string, input: unknown, output: unknown = null) {
  return {
    type: "tool_call",
    callId,
    name,
    status: "completed",
    error: null,
    detail: { type: "unknown", input, output },
  } satisfies AgentTimelineItem;
}

const noPages: PageReader = { get: async () => null };

describe("live voice transcript", () => {
  test("includes the agent's thoughts, the newest in full and older ones shortened", async () => {
    const older = `Older plan: ${"o".repeat(2_000)} end of older plan`;
    const newest = `Now checking the failing test. ${"n".repeat(RECENT_THOUGHT_CHARS - 100)}`;
    const { transcript } = await readTranscriptPage(
      timeline([
        { type: "user_message", text: "Fix the build", messageId: "m1" },
        { type: "reasoning", text: older },
        { type: "assistant_message", text: "Looking at CI first." },
        { type: "reasoning", text: newest },
      ]),
      noPages,
      AGENT_ID,
      0,
    );

    expect(transcript).toContain(`[Thought] ${newest}`);
    const olderLine = transcript.split("\n").find((line) => line.startsWith("[Thought] Older"));
    expect(olderLine).toBeDefined();
    expect(olderLine).toContain("[Thought shortened]");
    expect(olderLine).toContain("end of older plan");
    expect(olderLine!.length).toBeLessThanOrEqual("[Thought] ".length + OLDER_THOUGHT_CHARS);
  });

  test("reads a shown page as its text, from its markup, the page store, or only its address", async () => {
    const html = [
      "<html><head><title>Ignored</title><style>.card{color:red}</style></head><body>",
      "<h1>Release plan</h1><p>Ship on <b>Friday</b> &amp; tell QA.</p>",
      "<ul><li>Tests green</li><li>Docs updated</li></ul>",
      "<table><tr><th>Host</th><th>State</th></tr><tr><td>dev</td><td>deployed</td></tr></table>",
      '<img src="a.png" alt="Architecture diagram">',
      '<pre class="mermaid">flowchart LR\n  A --> B</pre>',
      "<script>const hidden = 'from a script';</script></body></html>",
    ].join("");
    const pages: PageReader = {
      get: async (pageId) => (pageId === PAGE_ID ? "<p>Stored page body</p>" : null),
    };
    const { transcript } = await readTranscriptPage(
      timeline([
        showPage("c1", "show_page", { title: "Plan", html }),
        showPage("c2", "mcp__paseo__show_page", { title: "Stored", path: "/work/page.html" }, [
          { type: "text", text: `Shown page ${PAGE_ID}. The page is in the reply.` },
        ]),
        showPage("c3", "show_page", { title: "Dev app", url: "http://localhost:5173" }),
      ]),
      pages,
      AGENT_ID,
      0,
    );

    expect(transcript).toBe(
      [
        "[Page shown] Plan",
        "Release plan",
        "Ship on Friday & tell QA.",
        "- Tests green",
        "- Docs updated",
        "Host | State",
        "dev | deployed",
        "[Image: Architecture diagram]",
        "flowchart LR",
        "A --> B",
        "[Page shown] Stored",
        "Stored page body",
        "[Page shown] Dev app",
        "A live page at http://localhost:5173; only its address is in the transcript.",
      ].join("\n"),
    );
  });
});
