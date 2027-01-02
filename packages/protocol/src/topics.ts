import { z } from "zod";

const key = z.string().min(1).max(300);
const line = z.string().min(1).max(600);
export const TopicAgentSchema = z.object({
  serverId: key,
  agentId: key,
  name: key,
  host: key,
  project: key,
});
export type TopicAgent = z.infer<typeof TopicAgentSchema>;
export const TopicSourceSchema = z.object({
  serverId: key,
  agentId: key,
  itemId: key,
  epoch: key.optional(),
  seq: z.number().int().positive().optional(),
  threadId: key.optional(),
  commentId: key.optional(),
  at: z.string(),
  originTopicId: key.optional(),
});
export type TopicSource = z.infer<typeof TopicSourceSchema>;
export const TopicActionSchema = z.union([
  z.object({ recipient: line, text: z.string().min(1).max(12000) }),
  z.object({ steps: z.array(line).min(1).max(24) }),
]);
export const TopicProposalSchema = z.object({
  id: key,
  asker: TopicAgentSchema,
  question: line,
  recommendation: line,
  action: TopicActionSchema,
});
export const TopicStateSchema = z.enum([
  "discussing",
  "needs_you",
  "working",
  "waiting",
  "settled",
]);
export type TopicState = z.infer<typeof TopicStateSchema>;
export const TopicPrioritySchema = z.enum(["high", "normal", "low"]);
export const TopicOutcomeSchema = z.object({
  kind: z.enum(["decided", "done", "dropped"]),
  line: line,
  at: z.string(),
});
export const TopicSchema = z.object({
  assignee: TopicAgentSchema.optional(),
  mergedFacts: z.array(line).optional(),
  id: key,
  revision: z.number().int(),
  title: key,
  line,
  priority: TopicPrioritySchema,
  state: TopicStateSchema,
  facts: z.array(line).max(3),
  owner: TopicAgentSchema,
  agents: z.array(TopicAgentSchema),
  sources: z.array(TopicSourceSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  date: z.string().nullable(),
  rank: z.number().nullable(),
  proposal: TopicProposalSchema.nullable(),
  outcomes: z.array(TopicOutcomeSchema),
  delivery: z.string().nullable(),
  aliases: z.array(key),
});
export type Topic = z.infer<typeof TopicSchema>;
export const TopicVersionSchema = z.object({ id: key, revision: z.number().int().positive() });
export const TopicCommandSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("answer"),
    ...TopicVersionSchema.shape,
    proposalId: key,
    choice: z.enum(["approve", "later", "drop"]),
  }),
  z.object({
    op: z.literal("message"),
    ...TopicVersionSchema.shape,
    text: z.string().min(1).max(12000),
  }),
  z.object({ op: z.literal("close"), ...TopicVersionSchema.shape }),
  z.object({ op: z.literal("drop"), items: z.array(TopicVersionSchema).min(1) }),
  z.object({ op: z.literal("reorder"), items: z.array(TopicVersionSchema).min(1) }),
  z.object({ op: z.literal("merge"), from: TopicVersionSchema, into: TopicVersionSchema }),
]);
export type TopicCommand = z.infer<typeof TopicCommandSchema>;

export const TopicToolSchema = z.object({
  op: z.enum(["list", "create", "update", "close", "merge"]),
  id: key.optional(),
  into: key.optional(),
  ifRevision: z.number().int().positive().optional(),
  title: key.optional(),
  line: line.optional(),
  facts: z.array(line).max(3).optional(),
  state: z.enum(["discussing", "needs_you", "working", "waiting"]).optional(),
  priority: TopicPrioritySchema.optional(),
  date: z.string().max(48).nullable().optional(),
  question: line.optional(),
  recommendation: line.optional(),
  action: TopicActionSchema.optional(),
  failure: line.optional(),
  outcome: z.enum(["decided", "done", "dropped"]).optional(),
  threadId: key.optional(),
  messageId: key.optional(),
});
export type TopicToolInput = z.infer<typeof TopicToolSchema>;
export const TopicQuerySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read"), since: z.number().int().optional() }),
  z.object({ kind: z.literal("app"), command: TopicCommandSchema }),
  z.object({
    kind: z.literal("agent"),
    input: TopicToolSchema,
    actor: TopicAgentSchema,
    source: TopicSourceSchema.optional(),
  }),
  z.object({ kind: z.literal("receipt"), messageId: key, agentId: key }),
]);
export type TopicQuery = z.infer<typeof TopicQuerySchema>;
export const TopicsRequestSchema = z.object({
  type: z.literal("topics.sync.request"),
  requestId: z.string(),
  query: TopicQuerySchema,
});
export const TopicsResponseSchema = z.object({
  type: z.literal("topics.sync.response"),
  payload: z.object({
    requestId: z.string(),
    error: z.string().nullable(),
    cursor: z.number().int().optional(),
    items: z.array(TopicSchema).optional(),
    receipt: z.enum(["missing", "queued", "held", "received", "absent", "failed"]).optional(),
  }),
});
export type TopicResult = Omit<
  z.infer<typeof TopicsResponseSchema>["payload"],
  "requestId" | "error"
>;
