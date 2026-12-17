import { describe, expect, it } from "vitest";
import type { AgentPromptInput } from "./agent-sdk-types.js";
import {
  buildVoiceContextAttachment,
  prependVoiceContext,
  VOICE_CONTEXT_MAX_CHARS,
} from "./voice-context.js";
import { createVoiceMirrorItem } from "./voice-mirror.js";

const row = (role: "user" | "assistant", text: string) => ({
  item: createVoiceMirrorItem(role, text),
});

describe("buildVoiceContextAttachment", () => {
  it("renders the voice conversation oldest first as hidden chat-history context", () => {
    const attachment = buildVoiceContextAttachment([
      row("user", " where are we? "),
      row("assistant", "Mid-refactor."),
      { item: { type: "assistant_message", text: "an agent row, not voice" } },
    ]);

    expect(attachment).toMatchObject({
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Voice conversation",
    });
    const text = attachment!.text;
    expect(text.startsWith("<voice-conversation>\nSince your last prompt")).toBe(true);
    expect(
      text.endsWith(
        "\nUser (voice): where are we?\nVoice assistant: Mid-refactor.\n</voice-conversation>",
      ),
    ).toBe(true);
    expect(text).not.toContain("an agent row");
  });

  it("has nothing to deliver when no row holds words", () => {
    expect(buildVoiceContextAttachment([])).toBeNull();
    expect(buildVoiceContextAttachment([row("user", "   ")])).toBeNull();
  });

  it("keeps the newest lines within the cap and marks the cut", () => {
    const rows = Array.from({ length: 400 }, (_, index) =>
      row(index % 2 === 0 ? "user" : "assistant", `line ${index} ${"x".repeat(100)}`),
    );

    const text = buildVoiceContextAttachment(rows)!.text;

    expect(text.length).toBeLessThanOrEqual(VOICE_CONTEXT_MAX_CHARS);
    expect(text).toContain("[Earlier voice conversation omitted]");
    expect(text).toContain("line 399 ");
    expect(text).not.toContain("line 0 ");
    // The kept lines are a contiguous newest run, still oldest first.
    const kept = [...text.matchAll(/line (\d+) /g)].map((match) => Number(match[1]));
    expect(kept).toEqual(kept.toSorted((a, b) => a - b));
    expect(kept.at(-1)).toBe(399);
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.at(0)! + kept.length - 1).toBe(399);
  });

  it("keeps the end of a single line that exceeds the cap", () => {
    const text = buildVoiceContextAttachment([row("user", `${"a".repeat(500)}END`)], 600)!.text;

    expect(text.length).toBeLessThanOrEqual(600);
    expect(text).toContain("[Message truncated]");
    expect(text).toContain("aEND");
  });
});

describe("prependVoiceContext", () => {
  const context = buildVoiceContextAttachment([row("user", "hi")])!;

  it("puts the context before a plain prompt's text", () => {
    expect(prependVoiceContext("do it", context)).toEqual([
      context,
      { type: "text", text: "do it" },
    ]);
  });

  it("follows an existing handoff so history reads oldest first", () => {
    const handoff = {
      type: "text" as const,
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text: "earlier",
    };
    const prompt: AgentPromptInput = [handoff, { type: "text", text: "do it" }];

    expect(prependVoiceContext(prompt, context)).toEqual([
      handoff,
      context,
      { type: "text", text: "do it" },
    ]);
  });
});
