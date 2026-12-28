import { z } from "zod";

/**
 * Agent watches: what will wake an agent. n8n runs every one of them (a row of
 * a shared hub, or a workflow of its own) and is the source of truth; Paseo
 * reads them, shows them on the agent, and sets or cancels them.
 */

export const AgentWatchSchema = z.object({
  /** "time:<id>", "mail:<sub_id>" or "flow:<n8n workflow id>". */
  id: z.string(),
  /** The agent it wakes. */
  agentId: z.string(),
  /** "time" (a reminder), "mail", "event" (something pushes) or "poll" (n8n keeps checking). */
  kind: z.string(),
  /** What it waits for, in plain words. */
  label: z.string(),
  /** What the agent does when woken; only known for a hub's rows. */
  instructions: z.string().nullable(),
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
  /** Data table and workflow of the reminder hub (scripts/n8n/reminder-hub.mjs). */
  timeTableId: z.string(),
  timeHubWorkflowId: z.string(),
  /** Data table and workflow of the shared Gmail watch hub. */
  mailTableId: z.string(),
  mailHubWorkflowId: z.string(),
  /** The agent event bus: watches subscribed to it are dead while it is off. */
  busTableId: z.string().optional(),
  busWorkflowId: z.string().optional(),
});
export type AgentWatchesConfig = z.infer<typeof AgentWatchesConfigSchema>;
