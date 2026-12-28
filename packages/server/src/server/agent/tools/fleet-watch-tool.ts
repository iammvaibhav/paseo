import { z } from "zod";
import { AgentWatchSchema, type AgentWatch } from "@getpaseo/protocol/agent-watches";
import type { AgentWatchService, ChangeTimeWatchInput } from "../../agent-watches/service.js";
import {
  DEFAULT_WATCH_TIME_ZONE,
  resolveUntil,
  resolveWatchTime,
} from "../../agent-watches/watch-time.js";
import { ensureValidJson } from "../../json-utils.js";
import { resolveTargetHost, type RegisterFleetControlToolsOptions } from "./fleet-control-tools.js";
import type { PaseoToolExecutionContext, PaseoToolResult } from "./types.js";

const LABEL_MAX_LENGTH = 120;
const PROMPT_MAX_LENGTH = 8000;

export interface RegisterFleetWatchToolOptions extends RegisterFleetControlToolsOptions {
  agentWatches?: AgentWatchService | null;
  callerAgentId?: string;
}

const INPUT_SCHEMA = {
  action: z
    .enum(["create", "list", "change", "cancel"])
    .describe("create and change set a time; list and cancel cover watches of every kind."),
  prompt: z
    .string()
    .min(1)
    .max(PROMPT_MAX_LENGTH)
    .optional()
    .describe(
      "create: what to do when woken, with everything needed to do it and its limits. It arrives as a prompt in the agent's chat.",
    ),
  label: z
    .string()
    .min(1)
    .max(LABEL_MAX_LENGTH)
    .optional()
    .describe(
      'What it is for in a few plain words, e.g. "check the visa status". The user sees it on the agent. Default: the start of prompt.',
    ),
  at: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Wake once at this time: 18:00 (the next one), 2027-01-20T09:00 (in timeZone) or an ISO instant with offset.",
    ),
  inMinutes: z.number().int().min(1).optional().describe("Wake once, this many minutes from now."),
  repeat: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Wake again and again: "daily 09:00", "weekdays 09:00", "mon,thu 18:00" or a 5-field cron expression.',
    ),
  timeZone: z
    .string()
    .min(1)
    .optional()
    .describe(`IANA time zone of at, repeat and until. Default ${DEFAULT_WATCH_TIME_ZONE}.`),
  until: z
    .string()
    .optional()
    .describe('With repeat: stop after this date or time. change: "" removes it.'),
  watchId: z.string().min(1).optional().describe("change and cancel: the id that list shows."),
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The agent to wake (create) or whose watches to list. Default: you. Required through ToolHive or another MCP client: pass your own id, $PASEO_AGENT_ID.",
    ),
  all: z.boolean().optional().describe("list: the watches of every agent."),
  createdBy: z.string().min(1).optional().describe("Who asked for it. Default: the caller."),
};

type WatchInput = z.infer<z.ZodObject<typeof INPUT_SCHEMA>>;

const OUTPUT_SCHEMA = {
  ok: z.boolean(),
  watch: AgentWatchSchema.nullable().optional(),
  watches: z.array(AgentWatchSchema).optional(),
  staleSince: z.string().nullable().optional(),
  error: z.string().optional(),
};

function firstLine(prompt: string): string {
  const line = prompt.trim().split("\n")[0]!.trim();
  return line.length > LABEL_MAX_LENGTH
    ? `${line.slice(0, LABEL_MAX_LENGTH - 1).trimEnd()}…`
    : line;
}

export function registerFleetWatchTool(options: RegisterFleetWatchToolOptions): void {
  const targetAgent = async (input: WatchInput): Promise<string> => {
    const agentId = input.agentId ?? options.callerAgentId;
    if (!agentId) {
      throw new Error("Pass agentId: your own id is in $PASEO_AGENT_ID");
    }
    const resolved = await resolveTargetHost(agentId, undefined, options);
    if (resolved.error) throw new Error(resolved.error);
    return resolved.agentId;
  };

  const create = async (
    watches: AgentWatchService,
    input: WatchInput,
    callerClient: string | undefined,
  ): Promise<AgentWatch> => {
    if (!input.prompt) throw new Error("create needs prompt: what to do when woken");
    const now = new Date();
    const time = resolveWatchTime(input, now);
    if (input.until && !time.cron) throw new Error("until only goes with repeat");
    const caller = options.callerAgentId ? `agent:${options.callerAgentId}` : "mcp";
    return watches.create({
      agentId: await targetAgent(input),
      prompt: input.prompt,
      label: input.label ?? firstLine(input.prompt),
      time,
      until: input.until ? resolveUntil(input.until, time.timeZone, now) : null,
      createdBy: input.createdBy ?? callerClient ?? caller,
    });
  };

  const change = async (watches: AgentWatchService, input: WatchInput): Promise<AgentWatch> => {
    if (!input.watchId) throw new Error("change needs watchId");
    const now = new Date();
    const newTime = [input.at, input.inMinutes, input.repeat].some((value) => value !== undefined);
    const changes: ChangeTimeWatchInput = { watchId: input.watchId };
    if (input.prompt !== undefined) changes.prompt = input.prompt;
    if (input.label !== undefined) changes.label = input.label;
    if (newTime) changes.time = resolveWatchTime(input, now);
    if (input.until !== undefined) {
      const timeZone = input.timeZone ?? DEFAULT_WATCH_TIME_ZONE;
      changes.until = input.until ? resolveUntil(input.until, timeZone, now) : null;
    }
    return watches.change(changes);
  };

  const run = async (
    watches: AgentWatchService,
    input: WatchInput,
    context: PaseoToolExecutionContext | undefined,
  ): Promise<{ watch?: AgentWatch; watches?: AgentWatch[]; staleSince?: string | null }> => {
    switch (input.action) {
      case "create":
        return { watch: await create(watches, input, context?.callerClient) };
      case "change":
        return { watch: await change(watches, input) };
      case "cancel": {
        if (!input.watchId) throw new Error("cancel needs watchId");
        const watch = await watches.cancel(input.watchId);
        if (!watch) throw new Error(`There is no watch "${input.watchId}"`);
        return { watch };
      }
      case "list": {
        const { items, staleSince } = await watches.list();
        if (input.all) return { watches: items, staleSince };
        const agentId = await targetAgent(input);
        return { watches: items.filter((watch) => watch.agentId === agentId), staleSince };
      }
    }
  };

  options.registerTool(
    "fleet_watch",
    {
      title: "Watch: wake me later",
      description:
        "Reminders and watches: wake an agent (you, by default) with a prompt in its own chat, once or " +
        "repeatedly, even if it is idle, closed or on a host that restarted. One call sets it: " +
        '{action: "create", prompt: "Check the visa status and tell Vaibhav", label: "visa status", ' +
        'repeat: "daily 09:00"}, or at / inMinutes for a one-off, which removes itself after it fired. ' +
        "n8n runs it, and the user sees it on the agent. list also shows the watches on mail, Slack, " +
        "webhooks and pages that the agent-watch skill sets up in n8n; cancel stops any of them.",
      inputSchema: INPUT_SCHEMA,
      outputSchema: OUTPUT_SCHEMA,
    },
    async (input: WatchInput, context?: PaseoToolExecutionContext): Promise<PaseoToolResult> => {
      try {
        if (!options.agentWatches) throw new Error("Watches are not available on this host");
        const answer = await run(options.agentWatches, input, context);
        return { content: [], structuredContent: ensureValidJson({ ok: true, ...answer }) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [], structuredContent: { ok: false, error: message } };
      }
    },
  );
}
