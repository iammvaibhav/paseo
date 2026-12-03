import { describe, expect, test } from "vitest";
import { formatAgentModeBlock } from "@getpaseo/protocol/agent-modes";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../../../agent/agent-timeline-store-types.js";
import {
  OLDER_THOUGHT_CHARS,
  RECENT_THOUGHT_CHARS,
  readScreen,
  readSystemTranscript,
  readTranscript,
  type PageReader,
} from "./context.js";

const AGENT_ID = "agent-1";
const PAGE_ID = "pg_0123456789abcdef01234567";

/** A timeline whose rows have seq 1, 2, 3…, read the way the timeline store reads it. */
function timeline(items: AgentTimelineItem[]) {
  const rows = items.map((item, index) => ({ item, seq: index + 1 }));
  return {
    fetchTimeline: async (_agentId: string, options?: AgentTimelineFetchOptions) => {
      const limit = options?.limit ?? rows.length;
      if (options?.direction === "after") {
        return { rows: rows.slice(0, limit), hasOlder: false, hasNewer: limit < rows.length };
      }
      const start = Math.max(0, rows.length - limit);
      return { rows: rows.slice(start), hasOlder: start > 0, hasNewer: false };
    },
  };
}

/** `count` agent messages, "Message 0001" to "Message <count>", each about 110 characters. */
function longChat(count: number): AgentTimelineItem[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "assistant_message" as const,
    text: `Message ${String(index + 1).padStart(4, "0")} ${"x".repeat(90)}`,
  }));
}

function messageNumbers(transcript: string): number[] {
  return [...transcript.matchAll(/Message (\d{4})/g)].map((match) => Number(match[1]));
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
const LATEST_PAGE = { from: "latest", pages: [0] } as const;

describe("live voice transcript", () => {
  test("includes the agent's thoughts, the newest in full and older ones shortened", async () => {
    const older = `Older plan: ${"o".repeat(2_000)} end of older plan`;
    const newest = `Now checking the failing test. ${"n".repeat(RECENT_THOUGHT_CHARS - 100)}`;
    const { transcript } = await readTranscript(
      timeline([
        { type: "user_message", text: "Fix the build", messageId: "m1" },
        { type: "reasoning", text: older },
        { type: "assistant_message", text: "Looking at CI first." },
        { type: "reasoning", text: newest },
      ]),
      noPages,
      AGENT_ID,
      LATEST_PAGE,
    );

    expect(transcript).toContain(`[Thought] ${newest}`);
    const olderLine = transcript.split("\n").find((line) => line.startsWith("[Thought] Older"));
    expect(olderLine).toBeDefined();
    expect(olderLine).toContain("[Thought shortened]");
    expect(olderLine).toContain("end of older plan");
    expect(olderLine!.length).toBeLessThanOrEqual("[Thought] ".length + OLDER_THOUGHT_CHARS);
  });

  test("reads a user message as the chat shows it: the approach label, not the mode's instructions", async () => {
    const { transcript } = await readTranscript(
      timeline([
        {
          type: "user_message",
          text: `${formatAgentModeBlock("solo", "Do the task yourself; never delegate.")}Fix the build`,
          messageId: "m1",
        },
      ]),
      noPages,
      AGENT_ID,
      LATEST_PAGE,
    );

    expect(transcript).toBe("[User] (Approach: Build) Fix the build");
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
    const { transcript } = await readTranscript(
      timeline([
        showPage("c1", "show_page", { title: "Plan", html }),
        showPage("c2", "mcp__paseo__show_page", { title: "Stored", path: "/work/page.html" }, [
          { type: "text", text: `Shown page ${PAGE_ID}. The page is in the reply.` },
        ]),
        showPage("c3", "show_page", { title: "Dev app", url: "http://localhost:5173" }),
      ]),
      pages,
      AGENT_ID,
      LATEST_PAGE,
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

  test("pages back through a long chat to its first message, three pages a read, with no gaps or repeats", async () => {
    const reader = timeline(longChat(3_000));
    const seen: number[] = [];
    let reads = 0;
    for (let first = 0; ; first += 3) {
      const read = await readTranscript(reader, noPages, AGENT_ID, {
        from: "latest",
        pages: [first, first + 1, first + 2],
      });
      reads += 1;
      // Several pages read in time order: the oldest page first.
      seen.unshift(...messageNumbers(read.transcript));
      if (!read.hasMore) break;
    }

    expect(reads).toBeGreaterThan(5);
    expect(seen).toEqual(Array.from({ length: 3_000 }, (_, index) => index + 1));
  });

  test("reads forward from the start, several pages in time order with page headers", async () => {
    const read = await readTranscript(timeline(longChat(3_000)), noPages, AGENT_ID, {
      from: "start",
      pages: [1, 0],
    });

    expect(read.pages).toEqual([0, 1]);
    expect(read.hasMore).toBe(true);
    expect(read.transcript.startsWith("[Page 0]\n")).toBe(true);
    const numbers = messageNumbers(read.transcript);
    expect(numbers[0]).toBe(1);
    expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, index) => index + 1));
    expect(read.transcript.indexOf("[Page 1]")).toBeGreaterThan(
      read.transcript.indexOf("[Page 0]"),
    );
  });

  test("the brief carries the conversation's opening only when its latest part stops short of it", async () => {
    const long = await readSystemTranscript(timeline(longChat(3_000)), noPages, AGENT_ID);
    expect(messageNumbers(long.opening ?? "")[0]).toBe(1);
    expect(long.latest.startsWith("[Earlier chat history omitted]\n")).toBe(true);
    expect(messageNumbers(long.latest).at(-1)).toBe(3_000);

    const short = await readSystemTranscript(timeline(longChat(5)), noPages, AGENT_ID);
    expect(short.opening).toBeNull();
    expect(messageNumbers(short.latest)).toEqual([1, 2, 3, 4, 5]);
  });

  test("reads the screen from its top row down, and names the pages that hold it", async () => {
    const reader = timeline(longChat(3_000));
    const scrolled = await readScreen(reader, noPages, AGENT_ID, { seq: 1_500, atLatest: false });

    expect(scrolled.atLatest).toBe(false);
    expect(messageNumbers(scrolled.transcript)[0]).toBe(1_500);
    const [top] = scrolled.pages;
    const page = await readTranscript(reader, noPages, AGENT_ID, { from: "latest", pages: [top!] });
    expect(messageNumbers(page.transcript)).toContain(1_500);

    const latest = await readScreen(reader, noPages, AGENT_ID, { seq: 2_990, atLatest: true });
    expect(latest).toMatchObject({ atLatest: true, pages: [0] });
    expect(messageNumbers(latest.transcript).at(-1)).toBe(3_000);
  });
});
