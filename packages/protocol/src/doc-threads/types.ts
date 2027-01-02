import { z } from "zod";

// Threads on a line of a file, on a chat message, or on a page in the chat. They live on
// the agent's host: the daemon owns the data and the agent's answers; the Paseo app and the
// VS Code extension only show them. The code calls all of them doc threads.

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
    /**
     * What the user selected in the quoted lines of a file, as the client showed it. The text on
     * each side tells which of several equal words it is. Missing when whole lines were chosen.
     */
    selected: z
      .object({
        text: z.string().min(1).max(20000),
        before: z.string().max(2000).optional(),
        after: z.string().max(2000).optional(),
      })
      .optional(),
  })
  .refine((anchor) => anchor.endLine >= anchor.startLine, {
    message: "endLine must be >= startLine",
  });
export type DocThreadAnchor = z.infer<typeof DocThreadAnchorSchema>;

export const DocThreadMessageSchema = z.object({
  id: z.string().optional(),
  author: DocThreadAuthorSchema,
  body: z.string().min(1).max(50000),
  ts: z.string(),
  /**
   * `summary`: what a fork's thread sent to the agent. `fork`: the user's message that turned the
   * thread over to a fork; the agent answered what is above it. Unknown kinds show as a message.
   */
  kind: z.string().optional(),
});
export type DocThreadMessage = z.infer<typeof DocThreadMessageSchema>;

/**
 * What a thread is about when it is not a file. `itemId` is the call that showed the page.
 * The quote and its surroundings are in the anchor; its lines mean nothing here.
 */
export const DocThreadSubjectSchema = z.object({
  /**
   * `message`, `page`, or `chat` for a thread on none of its text, whose `itemId` is empty and
   * whose quote is the start of the question. Open, so that a client can list threads on kinds it
   * does not know.
   */
  kind: z.string(),
  /** The chat message, or the `show_page` call, the selection was made in. */
  itemId: z.string(),
  /** The page's title. */
  title: z.string().optional(),
  /** Where the item was in the agent's timeline, to load it from there. */
  cursor: z.object({ epoch: z.string(), seq: z.number().int() }).optional(),
});
export type DocThreadSubject = z.infer<typeof DocThreadSubjectSchema>;

/** `fork`: a copy of the agent that only this thread talks to. */
export const DocThreadAnswererSchema = z.enum(["agent", "fork"]);
export type DocThreadAnswerer = z.infer<typeof DocThreadAnswererSchema>;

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
  /** Relative to the agent's directory; absolute for a file outside it. Empty with a `subject`. */
  path: z.string(),
  // COMPAT(chatThreads): `subject`, `answeredBy`, `unread` and `answering` are set by daemons
  // with features.chatThreads, added 2026-12-24.
  /** Missing for a thread on a file. */
  subject: DocThreadSubjectSchema.optional(),
  answeredBy: DocThreadAnswererSchema.optional(),
  /** The agent that answers a forked thread, once there is one. Its permission requests show here. */
  forkAgentId: z.string().optional(),
  /** The agent wrote something, asks for a permission or failed, and the user has not seen it. */
  unread: z.boolean().optional(),
  /** The answer so far, while the agent writes it. */
  answering: z.string().optional(),
  // COMPAT(docThreadsWorkspace): the optional fields below are set by daemons
  // with features.docThreadsWorkspace, added 2026-12-24.
  /** Absolute path of the file on the host. */
  filePath: z.string().optional(),
  /** Title of the agent that answers. */
  agentTitle: z.string().optional(),
  placement: DocThreadPlacementSchema.optional(),
  delivery: DocThreadDeliverySchema.optional(),
  /**
   * Set by a daemon that sends `finished`: its fork, or an agent that one started, has work left, or
   * the agent has yet to answer what it was asked before the thread went to a fork.
   */
  busy: z.boolean().optional(),
  /**
   * `docThreadState` is `read`: nothing runs or waits for the user in it, and he has seen it all.
   * COMPAT(finishedThreads): a daemon that sends it also reads `onlyIfFinished`. Added 2026-12-28.
   */
  finished: z.boolean().optional(),
  anchor: DocThreadAnchorSchema,
  messages: z.array(DocThreadMessageSchema),
  status: DocThreadStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DocThread = z.infer<typeof DocThreadSchema>;
