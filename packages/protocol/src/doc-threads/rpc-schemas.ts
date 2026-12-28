import { z } from "zod";
// messages.ts holds these beside their siblings and imports this file, hence the lazy fields.
// Import this file through messages.ts only: entered from here, the cycle does not resolve.
import { AgentAttachmentSchema, QueuedProviderSwitchSchema } from "../messages.js";
import {
  DocThreadAnchorSchema,
  DocThreadAnswererSchema,
  DocThreadRecipientSchema,
  DocThreadSchema,
  DocThreadSubjectSchema,
} from "./types.js";

// Every doc_threads.* request/response pair follows docs/rpc-namespacing.md:
// params at the top level of the request, results under `payload`, and
// `error` null on success. `cwd` addresses the workspace (same convention as
// file_explorer_request). Threads live on the agent's host: the daemon serves
// them for agents it owns and errors otherwise.
//
// COMPAT(docThreadsWorkspace): listing without `agentId`, `content`, `send` and
// doc_threads.recipients need features.docThreadsWorkspace, added 2026-12-24.
//
// COMPAT(chatThreads): `subjects`, `subject`, `answeredBy`, a create without `path`,
// doc_threads.mark_read, .summarize, .send_summary and the .answering push need
// features.chatThreads, added 2026-12-24.
//
// COMPAT(threadsFromComposer): the subject kind `chat`, and `attachments` and `providerSwitch` of a
// create, need features.threadsFromComposer, added 2026-12-27.
//
// COMPAT(threadsToForks): `answeredBy` and `providerSwitch` of a reply need features.threadsToForks,
// added 2026-12-28. An older daemon would hand the message to the agent.

function request<T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.object({ type: z.literal(type), requestId: z.string(), ...shape });
}

function response<T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.object({
    type: z.literal(type),
    payload: z.object({ requestId: z.string(), error: z.string().nullable(), ...shape }),
  });
}

/**
 * Without `agentId`: every agent's threads on files under `cwd`, plus the ones
 * started from it on files outside. `path` narrows to one file, relative to
 * `cwd` or absolute. `content` is the text the client shows for that file
 * (unsaved edits, or another revision); `placement` then refers to it.
 * Threads on messages and pages come only with `subjects`, which needs `agentId`:
 * a client that knows files only would show them as broken ones.
 */
export const DocThreadsListRequestSchema = request("doc_threads.list.request", {
  cwd: z.string(),
  agentId: z.string().optional(),
  path: z.string().optional(),
  content: z.string().max(2_000_000).optional(),
  subjects: z.boolean().optional(),
});
export const DocThreadsListResponseSchema = response("doc_threads.list.response", {
  threads: z.array(DocThreadSchema),
});

/**
 * Creates the thread with the first user message. `send` also hands it to the agent, or to a
 * fork of it. A thread is on a file (`path`) or on something in the chat (`subject`).
 * `attachments` go to a fork with the message. `providerSwitch` is the provider the user has picked
 * in the message field and not sent anything to yet: the fork starts on it.
 */
export const DocThreadsCreateRequestSchema = request("doc_threads.create.request", {
  cwd: z.string(),
  agentId: z.string(),
  path: z.string().min(1).optional(),
  subject: DocThreadSubjectSchema.optional(),
  answeredBy: DocThreadAnswererSchema.optional(),
  anchor: DocThreadAnchorSchema,
  body: z.string().trim().min(1).max(50000),
  send: z.boolean().optional(),
  attachments: z.lazy(() => z.array(AgentAttachmentSchema)).optional(),
  providerSwitch: z.lazy(() => QueuedProviderSwitchSchema).optional(),
});
export const DocThreadsCreateResponseSchema = response("doc_threads.create.response", {
  thread: DocThreadSchema.nullable(),
});

/**
 * Appends a user message and reopens the thread. `send` also hands it to whoever answers the
 * thread. `answeredBy: "fork"` turns a thread of the agent over to a new fork, which gets this
 * message and all later ones; when no fork can start, the thread stays as it was and the request
 * fails. There is no way back, so "agent" changes nothing. `providerSwitch` as in a create.
 */
export const DocThreadsReplyRequestSchema = request("doc_threads.reply.request", {
  cwd: z.string(),
  threadId: z.string(),
  body: z.string().trim().min(1).max(50000),
  send: z.boolean().optional(),
  answeredBy: DocThreadAnswererSchema.optional(),
  providerSwitch: z.lazy(() => QueuedProviderSwitchSchema).optional(),
});
export const DocThreadsReplyResponseSchema = response("doc_threads.reply.response", {
  thread: DocThreadSchema.nullable(),
});

/**
 * With `onlyIfFinished`, a thread that has begun to work again stays open, and comes back so.
 * COMPAT(finishedThreads): only for a daemon that sends `finished`; an older one closes it.
 */
export const DocThreadsResolveRequestSchema = request("doc_threads.resolve.request", {
  cwd: z.string(),
  threadId: z.string(),
  resolved: z.boolean(),
  onlyIfFinished: z.boolean().optional(),
});
export const DocThreadsResolveResponseSchema = response("doc_threads.resolve.response", {
  thread: DocThreadSchema.nullable(),
});

/**
 * Delivers the given open threads to the agent as ONE prompt (file path,
 * anchor quote + line range, full thread history each). A running turn takes it
 * as a steer. `sent` is false when the agent is already on all of them.
 */
export const DocThreadsSendAllRequestSchema = request("doc_threads.send_all.request", {
  cwd: z.string(),
  agentId: z.string(),
  threadIds: z.array(z.string()).min(1).max(50),
});
export const DocThreadsSendAllResponseSchema = response("doc_threads.send_all.response", {
  sent: z.boolean(),
});

/** Agents that can take a new thread from `cwd`, the most recently used first. */
export const DocThreadsRecipientsRequestSchema = request("doc_threads.recipients.request", {
  cwd: z.string(),
});
export const DocThreadsRecipientsResponseSchema = response("doc_threads.recipients.response", {
  recipients: z.array(DocThreadRecipientSchema),
});

/** The user has the thread open: what the agent wrote so far is read. */
export const DocThreadsMarkReadRequestSchema = request("doc_threads.mark_read.request", {
  threadId: z.string(),
});
export const DocThreadsMarkReadResponseSchema = response("doc_threads.mark_read.response", {});

/** The thread's fork writes what was decided. Nothing is sent or stored. */
export const DocThreadsSummarizeRequestSchema = request("doc_threads.summarize.request", {
  threadId: z.string(),
});
export const DocThreadsSummarizeResponseSchema = response("doc_threads.summarize.response", {
  summary: z.string(),
});

/** Hands the summary, as the user left it, to the agent the thread was forked from. */
export const DocThreadsSendSummaryRequestSchema = request("doc_threads.send_summary.request", {
  threadId: z.string(),
  summary: z.string().trim().min(1).max(50000),
});
export const DocThreadsSendSummaryResponseSchema = response("doc_threads.send_summary.response", {
  thread: DocThreadSchema.nullable(),
});

/**
 * Push: the next piece of an answer being written. `offset` is where it belongs in the
 * thread's `answering` text; a client that is behind lists again.
 */
export const DocThreadsAnsweringMessageSchema = z.object({
  type: z.literal("doc_threads.answering"),
  subscriptionId: z.string().optional(),
  agentId: z.string(),
  threadId: z.string(),
  offset: z.number().int().nonnegative(),
  text: z.string(),
});
export type DocThreadsAnsweringMessage = z.infer<typeof DocThreadsAnsweringMessageSchema>;

/** Push: emitted when any thread mutates. Clients refetch doc_threads.list. */
export const DocThreadsChangedMessageSchema = z.object({
  type: z.literal("doc_threads.changed"),
  // Event-push delivery stamps the owning subscription (session event
  // subscriptions); absent on broadcast delivery and from older daemons.
  subscriptionId: z.string().optional(),
  agentId: z.string(),
  // Omitted when several paths changed; the client refetches every open path.
  path: z.string().optional(),
  threadIds: z.array(z.string()),
});
export type DocThreadsChangedMessage = z.infer<typeof DocThreadsChangedMessageSchema>;

export const DOC_THREADS_INBOUND_SCHEMAS = [
  DocThreadsListRequestSchema,
  DocThreadsCreateRequestSchema,
  DocThreadsReplyRequestSchema,
  DocThreadsResolveRequestSchema,
  DocThreadsSendAllRequestSchema,
  DocThreadsRecipientsRequestSchema,
  DocThreadsMarkReadRequestSchema,
  DocThreadsSummarizeRequestSchema,
  DocThreadsSendSummaryRequestSchema,
] as const;

export const DOC_THREADS_OUTBOUND_SCHEMAS = [
  DocThreadsListResponseSchema,
  DocThreadsCreateResponseSchema,
  DocThreadsReplyResponseSchema,
  DocThreadsResolveResponseSchema,
  DocThreadsSendAllResponseSchema,
  DocThreadsRecipientsResponseSchema,
  DocThreadsMarkReadResponseSchema,
  DocThreadsSummarizeResponseSchema,
  DocThreadsSendSummaryResponseSchema,
  DocThreadsChangedMessageSchema,
  DocThreadsAnsweringMessageSchema,
] as const;
