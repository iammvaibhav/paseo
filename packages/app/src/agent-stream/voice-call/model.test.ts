import { describe, expect, test } from "vitest";
import type { StreamItem, VoiceCallItem } from "@/types/stream";
import { createVoiceCallFold, voiceTaskRequest } from "./model";

const START = Date.parse("2026-12-25T10:00:00Z");
let seconds = 0;
const at = (step = 5) => new Date(START + (seconds += step) * 1000);

const spoken = (kind: "user_message" | "assistant_message", text: string, call = "c1") =>
  ({
    kind,
    id: `voice:${call ? `${call}:` : ""}${text}`,
    messageId: `voice:${call ? `${call}:` : ""}${text}`,
    voiceMirrorKind: "qa",
    text,
    timestamp: at(),
  }) as StreamItem;
const you = (text: string, call?: string) => spoken("user_message", text, call);
const voice = (text: string, call?: string) => spoken("assistant_message", text, call);
const typed = (text: string) =>
  ({ kind: "user_message", id: text, text, timestamp: at() }) as StreamItem;
const reply = (text: string) =>
  ({ kind: "assistant_message", id: text, text, timestamp: at() }) as StreamItem;
const notice = (message: string) =>
  ({
    kind: "notification",
    sourceType: "notification",
    level: "info",
    id: message,
    message,
    timestamp: at(),
  }) as StreamItem;
const TASK =
  "Said by voice: How is the deploy?\n\n(Your reply is read aloud by Paseo's voice assistant, so lead with the answer and keep it short. If you are in the middle of other work, answer this first.)";

/** Every row as text: a call as its lines, joined. */
const shown = (items: StreamItem[]) =>
  items.map((item) => {
    if (item.kind !== "voice_call") return "text" in item ? item.text : item.kind;
    const label = item.isContinued ? "call+" : "call";
    return `${label}[${item.lines.map((line) => voiceTaskRequest(line) ?? line.text).join("|")}]`;
  });
const calls = (items: StreamItem[]) =>
  items.filter((item): item is VoiceCallItem => item.kind === "voice_call");

describe("voice calls in the chat", () => {
  test("a call is one row, with its task beside it; a new question after an answer starts another", () => {
    const { tail } = createVoiceCallFold()(
      [
        you("Is it done?"),
        voice("I'm asking."),
        typed(TASK),
        reply("It is live."),
        voice("It is live, he says."),
        you("Thanks. And the app?"),
        voice("Asking."),
      ],
      [],
    );
    expect(shown(tail)).toEqual([
      "call[Is it done?|I'm asking.|How is the deploy?|It is live, he says.]",
      TASK,
      "It is live.",
      "call+[Thanks. And the app?|Asking.]",
    ]);
  });

  test("the length of the call and the host's notice go into the call's first row", () => {
    const { tail } = createVoiceCallFold()(
      [
        you("Hello"),
        reply("Hi"),
        you("Bye"),
        notice(
          "Voice call with Grok: 2 min 3 s. Grok voice on this host in the last 7 days: 5 min 0 s.",
        ),
        notice("Grok voice is not available: no login. Gemini took over this call."),
      ],
      [],
    );
    expect(tail.map((item) => item.kind)).toEqual([
      "voice_call",
      "assistant_message",
      "voice_call",
      "notification",
    ]);
    expect(calls(tail)[0]!.notice).toEqual({
      length: "2 min 3 s",
      detail: "Grok voice on this host in the last 7 days: 5 min 0 s.",
    });
    expect(calls(tail)[1]!.notice).toBeNull();
  });

  test("calls are told apart by their id, and in older chats by a long pause", () => {
    const old = [you("One", ""), voice("Two", "")];
    seconds += 3600;
    const { tail } = createVoiceCallFold()(
      [...old, you("Three", ""), you("Four", "c2"), you("Five", "c3")],
      [],
    );
    expect(shown(tail)).toEqual(["call[One|Two]", "call[Three]", "call[Four]", "call[Five]"]);
  });

  test("live lines join the row in the history, which keeps its identity between updates", () => {
    const fold = createVoiceCallFold();
    const history = [typed("Start"), you("One")];
    const settled = fold(history, []);
    const line = voice("Two");
    const live = fold(history, [line, reply("work")]);
    expect(shown(live.tail)).toEqual(["Start", "call[One|Two]"]);
    expect(shown(live.head)).toEqual(["work"]);
    expect(calls(live.tail)[0]!.id).toBe(calls(settled.tail)[0]!.id);
    expect(fold(history, [line, reply("work more")]).tail).toBe(live.tail);
    expect(shown(fold(history, []).tail)).toEqual(["Start", "call[One]"]);
    const grown = fold([...history, line], []);
    expect(fold([...history, line, reply("x")], []).tail[1]).toBe(grown.tail[1]);
  });

  test("reads the request out of every wording a task was sent with, and out of nothing else", () => {
    expect(voiceTaskRequest(typed(TASK))).toBe("How is the deploy?");
    expect(
      voiceTaskRequest(
        typed(
          "Asked by voice: Why?\n\n(Your reply is read aloud by Paseo's voice assistant, so lead with the answer.)",
        ),
      ),
    ).toBe("Why?");
    expect(voiceTaskRequest(typed("What was said by voice: nothing"))).toBeNull();
  });
});
