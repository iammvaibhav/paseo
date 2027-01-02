import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";
import { staysInThreads } from "./thread-turn.js";

const call = (name: string): AgentTimelineItem => ({
  type: "tool_call",
  callId: name,
  name,
  status: "completed",
  error: null,
  detail: { type: "plain_text", text: "" },
});
const says = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });
const question = call("answered_in_thread");
const reply = call("mcp__paseo__reply_to_thread");

describe("staysInThreads", () => {
  it("is true for a turn that only answers", () => {
    expect(staysInThreads([question, reply])).toBe(true);
    expect(staysInThreads([question, says("Let me look."), call("read"), reply])).toBe(true);
    expect(staysInThreads([question, reply, says("Do"), says("ne.")])).toBe(true);
    // Another question reached the agent before the turn ended.
    expect(staysInThreads([question, reply, question, reply, says("Done.")])).toBe(true);
    // Without the tool, the daemon puts the last message in the thread.
    expect(staysInThreads([question, says("x".repeat(900))])).toBe(true);
  });
  it("is true when it does more, and then only says that it is done", () => {
    expect(staysInThreads([question, reply, call("bash"), says("Done.")])).toBe(true);
  });
  it("is false once the agent says something else", () => {
    expect(staysInThreads([question, reply, says("It is 42.")])).toBe(false);
    expect(staysInThreads([question, reply, says("It is 42."), call("bash"), says("Done")])).toBe(
      false,
    );
    const message: AgentTimelineItem = { type: "user_message", text: "And the tests?" };
    expect(staysInThreads([question, reply, message, says("Green.")])).toBe(false);
    expect(staysInThreads([message, question, reply, says("Done.")])).toBe(false);
    expect(staysInThreads([])).toBe(false);
  });
});
