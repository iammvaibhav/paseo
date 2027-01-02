import { expect, test } from "vitest";
import { readArtifactCall } from "./tool-call.js";

const CREATED = '{"url":"open-artifacts://artifact/art_0abc"}';

function call(name: string, input: unknown, output: unknown) {
  return {
    type: "tool_call" as const,
    callId: "1",
    name,
    status: "completed" as const,
    error: null,
    detail: { type: "unknown" as const, input, output },
  };
}

test("a new artifact made through ToolHive is shown", () => {
  const parameters = { action: "publish", title: "Launch plan", type_url: "open-artifacts://type/page" };
  const item = call("toolhive_call_tool", { tool_name: "open_artifacts-Artifact", parameters }, CREATED);
  expect(readArtifactCall(item)).toEqual({ id: "art_0abc", title: "Launch plan", created: true });
});

test("a ToolHive script that makes one is shown", () => {
  const script = 'return open_artifacts_Artifact(action="publish", title="Plan")';
  const item = call("toolhive_execute_tool_script", { script }, { content: [{ text: CREATED }] });
  expect(readArtifactCall(item)).toMatchObject({ id: "art_0abc", created: true });
});

test("a change to an artifact is a change", () => {
  const parameters = { action: "publish", url: "open-artifacts://artifact/art_0abc", files: {} };
  const item = call("toolhive_call_tool", { tool_name: "open_artifacts-Artifact", parameters }, CREATED);
  expect(readArtifactCall(item)).toMatchObject({ id: "art_0abc", created: false });
});

test("comments, reads and the claude.ai artifacts tool stay ordinary tool calls", () => {
  const url = "open-artifacts://artifact/art_0abc";
  const reply = { action: "reply", url, text: "publish" };
  expect(
    readArtifactCall(call("x", { tool_name: "open_artifacts-ArtifactComments", parameters: reply }, CREATED)),
  ).toBeNull();
  const read = { tool_name: "open_artifacts-Artifact", parameters: { action: "read", url } };
  expect(readArtifactCall(call("x", read, CREATED))).toBeNull();
  const other = { tool_name: "artifacts-Artifact", parameters: { action: "publish" } };
  expect(readArtifactCall(call("x", other, CREATED))).toBeNull();
});
