import { z } from "zod";
import type { AgentToolCallItem } from "@/types/stream";

const artifactSchema = z.object({ id: z.string(), comment: z.string().optional() });

export type ThreadArtifact = z.output<typeof artifactSchema>;

/** The artifact whose comments a thread's row is about; null for a thread that lives in Paseo. */
export function artifactOfRow(item: AgentToolCallItem): ThreadArtifact | null {
  const artifact = artifactSchema.safeParse(item.payload.data.metadata?.artifact);
  return artifact.success ? artifact.data : null;
}

const COMMENTS_TOOL = /(?:^|[-_.])artifactcomments$/i;
const CALL_TOOL = /(?:^|[-_.])call_tool$/;

const replySchema = z.object({ action: z.literal("reply") });
const relayedReplySchema = z.object({
  tool_name: z.string().regex(COMMENTS_TOOL),
  parameters: replySchema,
});

/** The agent's reply in a comment thread. It reaches the tool directly or by name, through ToolHive. */
export function isArtifactReply(item: AgentToolCallItem): boolean {
  const { name, detail, status } = item.payload.data;
  if (detail.type !== "unknown" || status === "failed") return false;
  if (COMMENTS_TOOL.test(name)) return replySchema.safeParse(detail.input).success;
  return CALL_TOOL.test(name) && relayedReplySchema.safeParse(detail.input).success;
}
