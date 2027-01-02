import type { z } from "zod";
import type { TopicProposalSchema, TopicVersionSchema } from "@getpaseo/protocol/topics";

export type {
  Topic,
  TopicAgent,
  TopicCommand,
  TopicSource,
  TopicState,
} from "@getpaseo/protocol/topics";
export type TopicProposal = z.infer<typeof TopicProposalSchema>;
export type TopicVersion = z.infer<typeof TopicVersionSchema>;
