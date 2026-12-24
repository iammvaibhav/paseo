import { z } from "zod";

// Threaded file comments (doc threads). Threads live on the agent's host —
// the host that owns the agent. The daemon owns the data and the agent's
// answers; the Paseo app and the VS Code extension only show them.

/** Who wrote a thread message. */
export const DocThreadAuthorSchema = z.enum(["user", "agent"]);
export type DocThreadAuthor = z.infer<typeof DocThreadAuthorSchema>;

/** Thread lifecycle. */
export const DocThreadStatusSchema = z.enum(["open", "resolved"]);
export type DocThreadStatus = z.infer<typeof DocThreadStatusSchema>;

/**
 * Text-range anchor. `quote` is the selected text verbatim; `before`/`after`
 * carry up to 200 chars of surrounding file text so clients can re-anchor
 * after edits.
 */
export const DocThreadAnchorSchema = z
  .object({
    quote: z.string().min(1).max(20000),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    before: z.string().max(2000).optional(),
    after: z.string().max(2000).optional(),
  })
  .refine((anchor) => anchor.endLine >= anchor.startLine, {
    message: "endLine must be >= startLine",
  });
export type DocThreadAnchor = z.infer<typeof DocThreadAnchorSchema>;

export const DocThreadMessageSchema = z.object({
  author: DocThreadAuthorSchema,
  body: z.string().min(1).max(50000),
  ts: z.string(),
});
export type DocThreadMessage = z.infer<typeof DocThreadMessageSchema>;

/**
 * Where the anchor is in the text the thread was listed against: the file on
 * disk, or the `content` the client sent. `outdated` when that text no longer
 * contains the quote; the lines are then the last known ones, clamped.
 */
export const DocThreadPlacementSchema = z.object({
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  outdated: z.boolean(),
});
export type DocThreadPlacement = z.infer<typeof DocThreadPlacementSchema>;

/** Whether the agent is on the user's last message. */
export const DocThreadDeliverySchema = z.object({
  state: z.enum(["idle", "working", "failed"]),
  error: z.string().optional(),
});
export type DocThreadDelivery = z.infer<typeof DocThreadDeliverySchema>;

/** An agent the user can address a new thread to. */
export const DocThreadRecipientSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  provider: z.string(),
  running: z.boolean(),
});
export type DocThreadRecipient = z.infer<typeof DocThreadRecipientSchema>;

export const DocThreadSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  /** Relative to the agent's directory; absolute for a file outside it. */
  path: z.string(),
  // COMPAT(docThreadsWorkspace): the optional fields below are set by daemons
  // with features.docThreadsWorkspace, added 2026-12-24.
  /** Absolute path of the file on the host. */
  filePath: z.string().optional(),
  /** Title of the agent that answers. */
  agentTitle: z.string().optional(),
  placement: DocThreadPlacementSchema.optional(),
  delivery: DocThreadDeliverySchema.optional(),
  anchor: DocThreadAnchorSchema,
  messages: z.array(DocThreadMessageSchema),
  status: DocThreadStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DocThread = z.infer<typeof DocThreadSchema>;
