import { z } from "zod";

/**
 * Agent watches: what will wake an agent. n8n runs every one of them (a row of
 * its table, or a workflow of its own) and is the source of truth; Paseo reads
 * them, shows them on the agent, and sets or cancels them.
 */

/** What starts a watch's run: a clock, or something that comes in. */
export const WATCH_SOURCES = ["cron", "gmail", "whatsapp", "slack"] as const;
export type WatchSource = (typeof WATCH_SOURCES)[number];

export const AgentWatchSchema = z.object({
  /** Its id in the table, or "flow:<n8n workflow id>" for a workflow of its own. */
  id: z.string(),
  /** The agent it wakes. */
  agentId: z.string(),
  /** "time" (a reminder), "mail", "event" (something pushes) or "poll" (n8n keeps checking). */
  kind: z.string(),
  // COMPAT(watchSources): the optional fields were added 2026-12-29; remove optional after 2027-06-29.
  /** A WatchSource; null for a workflow of its own. */
  source: z.string().nullable().optional(),
  /** What it waits for, in plain words. */
  label: z.string(),
  /** What the agent does when woken; not known for a workflow of its own. */
  instructions: z.string().nullable(),
  /** The script that decides whether to wake the agent. */
  check: z.string().nullable().optional(),
  /** It ends with the first wake-up. */
  once: z.boolean().optional(),
  /** ISO instant at which the agent is woken with `deadlinePrompt` unless it was woken before. */
  deadlineAt: z.string().nullable().optional(),
  deadlinePrompt: z.string().nullable().optional(),
  /** ISO instant it was set at. */
  createdAt: z.string().nullable(),
  /** ISO instant of the next wake-up or check; null for a watch without a clock. */
  nextAt: z.string().nullable(),
  /** "Every day at 09:00", in the watch's time zone; null when it runs once or on events. */
  frequency: z.string().nullable(),
  timeZone: z.string().nullable(),
  /** ISO instant n8n last ran it: the last wake-up of a "time" watch, the last check of others. */
  lastRunAt: z.string().nullable(),
  /** ISO instant it stops by itself. */
  endsAt: z.string().nullable(),
  /** Why it cannot be trusted right now; null while it works. */
  problem: z.string().nullable(),
  /** What went wrong in its last run, also while it is not a problem yet. */
  lastError: z.string().nullable().optional(),
  /** The n8n workflow that runs it. */
  url: z.string().nullable(),
});
export type AgentWatch = z.infer<typeof AgentWatchSchema>;

export const AgentWatchesSchema = z.object({
  /** Soonest first; watches without a next time last. Never empty in an agent's snapshot. */
  items: z.array(AgentWatchSchema),
  /** Set while n8n cannot be read: `items` is the state of this instant. */
  staleSince: z.string().nullable(),
});
export type AgentWatches = z.infer<typeof AgentWatchesSchema>;

export const AgentWatchCancelRequestSchema = z.object({
  type: z.literal("agent.watch.cancel.request"),
  requestId: z.string(),
  agentId: z.string(),
  watchId: z.string(),
});
export type AgentWatchCancelRequest = z.infer<typeof AgentWatchCancelRequestSchema>;

export const AgentWatchCancelResponseSchema = z.object({
  type: z.literal("agent.watch.cancel.response"),
  payload: z.object({
    requestId: z.string(),
    agentId: z.string(),
    watchId: z.string(),
    /** False when the agent had no such watch. */
    cancelled: z.boolean(),
    error: z.string().nullable(),
  }),
});
export type AgentWatchCancelResponse = z.infer<typeof AgentWatchCancelResponseSchema>;

/** Central config `agentWatches`; the same on every host. */
export const AgentWatchesConfigSchema = z.object({
  /** The one host that calls n8n (any fleet host name). The others ask it. */
  hubHost: z.string(),
  /** n8n as hubHost reaches it, e.g. http://127.0.0.1:5678. */
  n8nUrl: z.string(),
  /** n8n as a browser reaches it, for links; default n8nUrl. */
  n8nWebUrl: z.string().optional(),
  /** n8n API key: an aside:// vault reference. */
  apiKey: z.string(),
  // COMPAT(watchTable): the table replaced the two hubs on 2026-12-29. A daemon from before
  // needs the four hub ids and a config without the table's ids must still parse; remove the
  // hub ids, and optional from the others, after 2027-06-29.
  timeTableId: z.string().optional(),
  timeHubWorkflowId: z.string().optional(),
  mailTableId: z.string().optional(),
  mailHubWorkflowId: z.string().optional(),
  /** The data table, one row per watch (scripts/n8n/agent-watches.mjs). */
  tableId: z.string().optional(),
  /** The workflow that runs every minute and gets the events. */
  workflowId: z.string().optional(),
  /** The workflow that looks for new mail. */
  mailWorkflowId: z.string().optional(),
  /** The agent event bus: watches subscribed to it are dead while it is off. */
  busTableId: z.string().optional(),
  busWorkflowId: z.string().optional(),
});
export type AgentWatchesConfig = z.infer<typeof AgentWatchesConfigSchema>;
