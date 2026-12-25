import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { lastAssistantMessageText } from "./assistant-message.js";

const call = (name: string): AgentTimelineItem => ({
  type: "tool_call",
  callId: name,
  name,
  status: "completed",
  error: null,
  detail: { type: "plain_text", text: "" },
});
const says = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });
const last = (...items: AgentTimelineItem[]) =>
  lastAssistantMessageText(
    items.map((item) => ({ item, turnId: "t2" })),
    "t2",
  );
const prompt: AgentTimelineItem = { type: "user_message", text: "Build it" };
const question = call("answered_in_thread");
const reply = call("reply_to_thread");

describe("lastAssistantMessageText", () => {
  it("leaves out the word that closes an answer in a side thread", () => {
    const thought: AgentTimelineItem = { type: "reasoning", text: "Nothing left" };
    expect(
      last(prompt, says("It is "), says("built."), question, reply, thought, says("Done")),
    ).toBe("It is built.");
    expect(
      last(prompt, says("Built."), question, reply, says("Done"), question, reply, says("Done.")),
    ).toBe("Built.");
  });
  it("keeps the word where it is the agent's own, or all there is", () => {
    expect(last(prompt, says("Building."), call("bash"), says("Done"))).toBe("Done");
    expect(last(prompt, says("Building."), question, reply, call("bash"), says("Done"))).toBe(
      "Done",
    );
    expect(last(question, reply, says("Done"))).toBe("Done");
    const earlier = { item: says("Built."), turnId: "t1" };
    const turn = [question, reply, says("Done")].map((item) => ({ item, turnId: "t2" }));
    expect(lastAssistantMessageText([earlier, ...turn], "t2")).toBe("Done");
  });
});
