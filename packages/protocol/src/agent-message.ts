import { z } from "zod";

/** What a client wants shown of its message where one line has to do; the agent never gets it. */
export const MessageDisplaySchema = z.object({
  /** Where the message came from, e.g. "WhatsApp". Absent means the client's name. */
  source: z.string().min(1).optional(),
  text: z.string().min(1),
});

/** Semantic provenance, independent of provider envelopes and timeline presentation. */
export const AgentMessageSchema = z.object({
  event: z.enum(["message", "finished", "errored", "permission-required", "closed"]),
  sender: z.object({
    /** An agent id, or for a "client" sender its name. */
    id: z.string().min(1),
    serverId: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    /** Absent means an agent. A client is a named caller such as grok-bot or an n8n flow. */
    kind: z.enum(["agent", "client"]).optional(),
    display: MessageDisplaySchema.optional(),
  }),
  text: z.string(),
});

export type AgentMessage = z.infer<typeof AgentMessageSchema>;
