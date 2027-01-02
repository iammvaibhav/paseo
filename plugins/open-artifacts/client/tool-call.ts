import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { z } from "zod";

export const cardSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  /** A new artifact is shown in the chat; a change to one is a line that opens it. */
  created: z.boolean(),
});

export type ArtifactCard = z.output<typeof cardSchema>;

type ToolCall = Parameters<
  PluginTimelineTransformerContribution<"tool_call">["transform"]
>[0]["item"];

const ARTIFACT_ID = /open-artifacts:\/\/artifact\/(art_[a-z0-9]+)/;
const TOOL = /open_artifacts[-_]artifact(?!comments|data)/i;
const TITLE = /"title\\*"\s*:\s*\\*"([^"\\]+)/;

/** The call and its answer as text. omp runs its MCP tools as shell commands too. */
function callText(detail: ToolCall["detail"]): { input: string; output: string } | null {
  if (detail.type === "shell") return { input: detail.command, output: detail.output ?? "" };
  if (detail.type !== "unknown") return null;
  return {
    input: JSON.stringify(detail.input ?? null),
    output: JSON.stringify(detail.output ?? null),
  };
}

/**
 * Reads a finished `publish` of the artifacts tool. Agents reach it through ToolHive, by name or
 * from a script, so this looks at the text of the call instead of one input shape.
 */
export function readArtifactCall(item: ToolCall): ArtifactCard | null {
  if (item.status !== "completed") return null;
  const call = callText(item.detail);
  if (!call || !TOOL.test(`${item.name} ${call.input}`) || !call.input.includes("publish")) {
    return null;
  }
  const changed = ARTIFACT_ID.exec(call.input)?.[1];
  const id = changed ?? ARTIFACT_ID.exec(call.output)?.[1];
  if (!id) return null;
  return { id, title: TITLE.exec(call.input)?.[1] ?? null, created: changed === undefined };
}
