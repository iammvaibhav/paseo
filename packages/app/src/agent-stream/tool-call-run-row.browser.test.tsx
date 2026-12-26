import { StyleSheet } from "react-native-unistyles";
import { toCssColor } from "@/test/highlight-dom";
import { within } from "@testing-library/dom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { ToolCall } from "@/components/message";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { createToolCallExpansion } from "@/tool-calls/expansion";
import {
  ToolCallExpansionContext,
  useExpandedToolCallGroups,
} from "@/tool-calls/expansion-context";
import { buildOverviewGroup } from "@/tool-calls/detail-level/overview/model";
import {
  TOOL_CALL_RUN_DETAIL_MAX_HEIGHT,
  ToolCallRunRow,
} from "@/tool-calls/detail-level/overview/view";
import type { ThoughtItem, ToolCallItem } from "@/types/stream";

void testI18n;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient();
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
});

function shellCall(
  id: string,
  command: string,
  status: "running" | "completed" = "completed",
  output = "ok",
): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: new Date("2026-04-20T00:00:00.000Z"),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: id,
        name: "Bash",
        status,
        error: null,
        detail: {
          type: "shell",
          command,
          output: status === "completed" ? output : undefined,
        },
      },
    },
  };
}

function thoughtCall(id: string, text: string): ThoughtItem {
  return {
    kind: "thought",
    id,
    text,
    status: "ready",
    timestamp: new Date("2026-04-20T00:00:00.000Z"),
  };
}

const CONTAINER_STYLE = { width: 640 };

describe("ToolCallRunRow", () => {
  it("keeps the same header DOM instance across 1 -> 2 tools and skips scrollToEnd when tool #1 is expanded", () => {
    const expansion = createToolCallExpansion();
    const call1Output = Array.from({ length: 30 }, (_, index) => `line-${index + 1}`).join("\n");
    const call1 = shellCall("c1", "cat server.log", "completed", call1Output);
    const call2 = shellCall("c2", "npm test", "running");

    function Harness({ calls }: { calls: readonly ToolCallItem[] }) {
      const expandedGroups = useExpandedToolCallGroups(expansion);
      const host = calls[0]!;
      const group =
        calls.length > 1
          ? buildOverviewGroup({
              id: host.id,
              calls,
              latest: calls.at(-1)!,
              isSealed: false,
            })
          : undefined;
      const isGroupExpanded = group ? expandedGroups.isExpanded(group.run.id, false) : false;

      return (
        <QueryClientProvider client={queryClient}>
          <ToolCallSheetProvider>
            <ToolCallExpansionContext.Provider value={expansion}>
              <div style={CONTAINER_STYLE}>
                <ToolCallRunRow
                  item={host}
                  group={group}
                  isGroupExpanded={isGroupExpanded}
                  isLastInSequence
                  autoExpandReasoning={false}
                  onGroupExpandedChange={expansion.setGroupExpanded}
                >
                  {group && isGroupExpanded
                    ? group.run.calls.map((call, index) => (
                        <ToolCall
                          key={call.id}
                          itemId={call.id}
                          toolName="Bash"
                          status={
                            call.kind === "tool_call" && call.payload.source === "agent"
                              ? call.payload.data.status
                              : "completed"
                          }
                          detail={
                            call.kind === "tool_call" && call.payload.source === "agent"
                              ? call.payload.data.detail
                              : undefined
                          }
                          isLastInSequence={index === group.run.calls.length - 1}
                          standalone={false}
                          maxDetailHeight={TOOL_CALL_RUN_DETAIL_MAX_HEIGHT}
                        />
                      ))
                    : null}
                </ToolCallRunRow>
              </div>
            </ToolCallExpansionContext.Provider>
          </ToolCallSheetProvider>
        </QueryClientProvider>
      );
    }

    act(() => root.render(<Harness calls={[call1]} />));

    const loneBadge = container.querySelector('[data-testid="tool-call-badge"]') as HTMLElement;
    expect(loneBadge).not.toBeNull();
    // Lone tool keeps its specific label + command secondary instead of "Ran 1 command".
    expect(loneBadge.textContent).not.toContain("Ran 1 command");
    expect(loneBadge.textContent).toContain("cat server.log");

    // Expand tool #1 by pressing the header button.
    const headerButtonBefore = loneBadge.querySelector('[role="button"]') as HTMLElement;
    act(() => headerButtonBefore.click());
    expect(container.textContent).toContain("line-1");

    // Transition 1 -> 2 calls: same DOM node stays mounted and expanded details keep place.
    act(() => root.render(<Harness calls={[call1, call2]} />));

    const groupBadge = container.querySelector('[data-testid="tool-call-group"]') as HTMLElement;
    expect(groupBadge).toBe(loneBadge);
    expect(groupBadge.querySelector('[role="button"]')).toBe(headerButtonBefore);

    // Group header aggregates cleanly without extra secondary running-tool text; child tool #1 stays expanded.
    expect(headerButtonBefore.textContent).toContain("Ran 2 commands");
    expect(headerButtonBefore.textContent).not.toContain("npm test");
    expect(container.textContent).toContain("line-1");
    expect(container.querySelectorAll('[data-testid="tool-call-badge"]').length).toBe(2);

    // ScrollView stays at scrollTop = 0 rather than auto-scrolling down to call2.
    const scroller = Array.from(groupBadge.querySelectorAll("*")).find((element) => {
      const style = getComputedStyle(element);
      return style.overflowY === "auto" || style.overflowY === "scroll";
    }) as HTMLElement | undefined;
    expect(scroller?.scrollTop ?? 0).toBe(0);
  });

  it("keeps the header instance across thought -> tool #1 without adding group secondary text", () => {
    const expansion = createToolCallExpansion();
    const thought = thoughtCall("t1", "Checking whether any webhooks failed.");
    const call1 = shellCall("c1", "git status", "completed", "clean");

    function Harness({ calls }: { calls: readonly (ThoughtItem | ToolCallItem)[] }) {
      const expandedGroups = useExpandedToolCallGroups(expansion);
      const host = calls[0]!;
      const group =
        calls.length > 1
          ? buildOverviewGroup({
              id: host.id,
              calls,
              latest: calls.at(-1)!,
              isSealed: false,
            })
          : undefined;
      return (
        <QueryClientProvider client={queryClient}>
          <ToolCallSheetProvider>
            <ToolCallExpansionContext.Provider value={expansion}>
              <div style={CONTAINER_STYLE}>
                <ToolCallRunRow
                  item={host}
                  group={group}
                  isGroupExpanded={group ? expandedGroups.isExpanded(group.run.id, false) : false}
                  isLastInSequence
                  autoExpandReasoning={false}
                  onGroupExpandedChange={expansion.setGroupExpanded}
                />
              </div>
            </ToolCallExpansionContext.Provider>
          </ToolCallSheetProvider>
        </QueryClientProvider>
      );
    }

    act(() => root.render(<Harness calls={[thought]} />));
    const headerBefore = container.querySelector('[role="button"]') as HTMLElement;
    expect(headerBefore).not.toBeNull();

    act(() => root.render(<Harness calls={[thought, call1]} />));
    const groupBadge = container.querySelector('[data-testid="tool-call-group"]') as HTMLElement;
    expect(groupBadge.querySelector('[role="button"]')).toBe(headerBefore);
    // The fork's summary counts thoughts first: "Thought 1 time · ran 1 command".
    expect(headerBefore.textContent).toContain("Thought 1 time · ran 1 command");
    expect(headerBefore.textContent).not.toContain("git status");
  });
});

function expandRow(
  render: (expansion: ReturnType<typeof createToolCallExpansion>) => React.ReactNode,
) {
  const expansion = createToolCallExpansion();
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ToolCallSheetProvider>
          <ToolCallExpansionContext.Provider value={expansion}>
            <div style={CONTAINER_STYLE}>{render(expansion)}</div>
          </ToolCallExpansionContext.Provider>
        </ToolCallSheetProvider>
      </QueryClientProvider>,
    ),
  );
  const header = container.querySelector<HTMLElement>('[role="button"]')!;
  act(() => header.click());
  return header;
}

// The fork draws tool rows flat: open details hang under the label with no box around them.
function expectNoFrame(header: HTMLElement) {
  // Sample the panels at the seam, above any controls inside the detail.
  const rect = header.getBoundingClientRect();
  const panels = document
    .elementsFromPoint(rect.left + rect.width / 2, rect.bottom + 2)
    .filter((node) => container.contains(node) && node.getBoundingClientRect().top >= rect.bottom);
  expect(panels.length).toBeGreaterThan(0);
  for (const panel of panels) {
    expect(getComputedStyle(panel).borderLeftWidth).toBe("0px");
    expect(getComputedStyle(panel).borderRightWidth).toBe("0px");
  }
}

it("draws no frame below the expanded Thinking header", () => {
  const header = expandRow((expansion) => (
    <ToolCallRunRow
      item={thoughtCall("thought", "Checking release notes")}
      group={undefined}
      isGroupExpanded={false}
      isLastInSequence
      autoExpandReasoning={false}
      onGroupExpandedChange={expansion.setGroupExpanded}
    />
  ));
  expect(container.textContent).toContain("Checking release notes");
  expectNoFrame(header);
});

const readDetail = { type: "read", filePath: "notes.txt", content: "Release notes" } as const;
const failedDetail = { type: "unknown", input: { text: "Hello" }, output: null } as const;
it("draws no frame below the expanded Read header", () => {
  const header = expandRow(() => (
    <ToolCall
      itemId="read"
      toolName="Read"
      status="completed"
      detail={readDetail}
      isLastInSequence
    />
  ));
  expect(container.textContent).toContain("Release notes");
  expectNoFrame(header);
});

const LONG_LINE = `start ${"word ".repeat(200)}end`;
type Detail = NonNullable<React.ComponentProps<typeof ToolCall>["detail"]>;
const BOXED: [string, Detail][] = [
  ["thought", { type: "plain_text", text: "start of a thought" }],
  ["shell", { type: "shell", command: LONG_LINE, output: "ok" }],
  ["read", { type: "read", filePath: "notes.txt", content: LONG_LINE }],
  ["write", { type: "write", filePath: "notes.txt", content: LONG_LINE }],
  ["fetch", { type: "fetch", url: "https://example.com", result: LONG_LINE }],
  ["search", { type: "search", query: "q", content: LONG_LINE }],
  ["found files", { type: "search", query: "q", filePaths: [LONG_LINE] }],
  ["JSON", { type: "unknown", input: { text: LONG_LINE }, output: null }],
];

/** The nearest filled box around the element, and the scroller that moves the text sideways. */
function boxOf(element: HTMLElement) {
  let scroller: HTMLElement | null = null;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === "auto" || style.overflowX === "scroll") scroller ??= node;
    if (style.backgroundColor !== "rgba(0, 0, 0, 0)") {
      return { box: node.getBoundingClientRect(), scroller };
    }
  }
  throw new Error("no box around the text");
}

it.each(BOXED)(
  "keeps the text of a %s off its box's edges, in line with the label",
  (_, detail) => {
    const header = expandRow(() => (
      <ToolCall itemId="row" toolName="Probe" status="completed" detail={detail} isLastInSequence />
    ));
    const text = [...container.querySelectorAll<HTMLElement>('[dir="auto"]')].findLast(
      (element) => !header.contains(element) && element.textContent!.includes("start"),
    )!;
    const { box, scroller } = boxOf(text);
    const label = header.querySelector<HTMLElement>('[dir="auto"]')!;
    // A read's line starts with its number.
    const first = detail.type === "read" ? (text.previousElementSibling ?? text) : text;
    const left = first.getBoundingClientRect().left;
    expect(left - box.left).toBeCloseTo(12, 0);
    expect(left).toBeCloseTo(label.getBoundingClientRect().left, 0);
    if (scroller) scroller.scrollLeft = scroller.scrollWidth;
    expect(box.right - text.getBoundingClientRect().right).toBeGreaterThanOrEqual(11.5);
  },
);

it("keeps the inline error heading and message in the destructive color", () => {
  expandRow(() => (
    <ToolCall
      itemId="failed"
      toolName="Probe"
      status="failed"
      error="Request failed"
      detail={failedDetail}
      isLastInSequence
    />
  ));
  const expected = StyleSheet.create((theme) => ({ error: { color: theme.colors.destructive } }));
  const color = toCssColor(container, expected.error.color);
  expect(getComputedStyle(within(container).getByText("Error")).color).toBe(color);
  expect(getComputedStyle(within(container).getByText("Request failed")).color).toBe(color);
});
