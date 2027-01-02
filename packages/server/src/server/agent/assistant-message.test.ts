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
  it("also after other work, and says nothing when that is all there is", () => {
    const note = call("memory_write");
    expect(last(prompt, says("Built."), question, reply, note, says("Done"))).toBe("Built.");
    expect(last(question, reply, says("It is 42."), note, says("Done"))).toBe("It is 42.");
    expect(last(question, reply, note, says("Done"))).toBeNull();
    const earlier = { item: says("Built."), turnId: "t1" };
    const turn = [question, reply, says("Done")].map((item) => ({ item, turnId: "t2" }));
    expect(lastAssistantMessageText([earlier, ...turn], "t2")).toBeNull();
    expect(lastAssistantMessageText([earlier, ...turn])).toBeNull();
  });
  it("keeps the word where it is the agent's own", () => {
    expect(last(prompt, says("Building."), call("bash"), says("Done"))).toBe("Done");
    expect(last(question, reply, prompt, says("Done"))).toBe("Done");
    expect(last(question, reply, call("agent_message"), says("Done"))).toBe("Done");
    expect(last(prompt, says("Done"), question, reply, says("Done"))).toBe("Done");
    // The daemon puts this in the thread.
    expect(last(question, call("bash"), says("Done"))).toBe("Done");
    expect(last(question, reply, says("D"))).toBe("D");
  });
});
