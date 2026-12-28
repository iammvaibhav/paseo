import { z } from "zod";
import {
  AgentWatchSchema,
  WATCH_SOURCES,
  type AgentWatch,
  type WatchSource,
} from "@getpaseo/protocol/agent-watches";
import { WatchTrialSchema } from "../../agent-watches/n8n-api.js";
import type {
  AgentWatchService,
  ChangeWatchInput,
  SavedWatch,
} from "../../agent-watches/service.js";
import {
  assertTimeZone,
  DEFAULT_WATCH_TIME_ZONE,
  resolveMoment,
  resolveWatchTime,
} from "../../agent-watches/watch-time.js";
import { ensureValidJson } from "../../json-utils.js";
import { resolveTargetHost, type RegisterFleetControlToolsOptions } from "./fleet-control-tools.js";
import type { PaseoToolExecutionContext, PaseoToolResult } from "./types.js";

const LABEL_MAX_LENGTH = 120;
const PROMPT_MAX_LENGTH = 8000;
const CHECK_MAX_LENGTH = 20_000;

export interface RegisterFleetWatchToolOptions extends RegisterFleetControlToolsOptions {
  agentWatches?: AgentWatchService | null;
  callerAgentId?: string;
}

const INPUT_SCHEMA = {
  action: z.enum(["create", "list", "change", "cancel"]),
  source: z
    .enum(WATCH_SOURCES)
    .optional()
    .describe(
      "create: what starts it. cron (default): the clock, with at, inMinutes or repeat. gmail: each new mail in `account`. whatsapp: each message others send to Wren's number (not Vaibhav's own). slack: each mention of Vaibhav and each DM to him.",
    ),
  account: z.enum(["personal", "work"]).optional().describe("With source gmail: which mailbox."),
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
      'What it is for in a few plain words, e.g. "the shop replies about the battery". The user sees it on the agent. Default: the start of prompt.',
    ),
  at: z
    .string()
    .min(1)
    .optional()
    .describe(
      "cron, once: 18:00 (the next one), 2027-01-20T09:00 (in timeZone) or an ISO instant with offset.",
    ),
  inMinutes: z.number().int().min(1).optional().describe("cron, once: this many minutes from now."),
  repeat: z
    .string()
    .min(1)
    .optional()
    .describe(
      'cron, again and again: "daily 09:00", "weekdays 09:00", "mon,thu 18:00", "every 10 minutes", "every 2 hours" or a 5-field cron expression.',
    ),
  timeZone: z
    .string()
    .min(1)
    .optional()
    .describe(`IANA time zone of the times given here. Default ${DEFAULT_WATCH_TIME_ZONE}.`),
  check: z
    .string()
    .max(CHECK_MAX_LENGTH)
    .optional()
    .describe(
      'A ToolHive script (Starlark, as in toolhive_execute_tool_script) that decides whether to wake the agent. It gets `event` (null for cron), `state` (what it returned last time, null at first) and `now`, and returns {"wake": True or False, "state": <small value to remember>, "details": "<text for the agent>"}; state and details may be left out. ' +
        "event has id, from, text, time, and: gmail to, subject; whatsapp chat, name, group; slack channel, thread, name, direct. " +
        "Without a check every run wakes the agent. It runs at every time or event, so let it only read: a script that sends would send each time. " +
        'Setting it runs it once on what is there now (the last few mails or messages); `trial` shows what it returned, nobody is woken, and a script that fails is refused. change: "" removes it.',
    ),
  once: z
    .boolean()
    .optional()
    .describe(
      "End with the first wake-up. Default: true, but false for repeat without a check. A deadline does not count as one.",
    ),
  deadline: z
    .string()
    .optional()
    .describe(
      'Wake the agent with deadlinePrompt if nothing woke it by then ("no answer by Friday 18:00"): 18:00, 2027-01-20T09:00 or an ISO instant. The watch goes on afterwards. change: "" removes it.',
    ),
  deadlinePrompt: z
    .string()
    .min(1)
    .max(PROMPT_MAX_LENGTH)
    .optional()
    .describe("What to do when nothing came by the deadline."),
  until: z
    .string()
    .optional()
    .describe('Stop the watch after this date or time. change: "" removes it.'),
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
  trial: WatchTrialSchema.nullable().optional(),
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

const namesTime = ({ at, inMinutes, repeat }: WatchInput) =>
  [at, inMinutes, repeat].some((value) => value !== undefined);

/** What only makes sense together, or with one source. */
function refuseMismatch(input: WatchInput, source: WatchSource): void {
  if (source !== "cron" && namesTime(input)) {
    throw new Error("at, inMinutes and repeat only go with source cron; deadline goes with all");
  }
  if ((source === "gmail") !== (input.account !== undefined)) {
    throw new Error('account ("personal" or "work") goes with source gmail, and only with it');
  }
  if (Boolean(input.deadline) !== Boolean(input.deadlinePrompt)) {
    throw new Error("deadline and deadlinePrompt go together");
  }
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
  ): Promise<SavedWatch> => {
    if (!input.prompt) throw new Error("create needs prompt: what to do when woken");
    const now = new Date();
    const source = input.source ?? "cron";
    const timeZone = input.timeZone ?? DEFAULT_WATCH_TIME_ZONE;
    assertTimeZone(timeZone);
    refuseMismatch(input, source);
    const time = source === "cron" ? resolveWatchTime(input, now) : null;
    if (input.until && time && !time.cron) {
      throw new Error("until does not go with at or inMinutes: they run once");
    }
    const moment = (value: string | undefined) =>
      value ? resolveMoment(value, timeZone, now) : null;
    const caller = options.callerAgentId ? `agent:${options.callerAgentId}` : "mcp";
    return watches.create({
      agentId: await targetAgent(input),
      prompt: input.prompt,
      label: input.label ?? firstLine(input.prompt),
      source,
      account: input.account ?? "",
      time,
      timeZone,
      check: input.check || null,
      once: input.once ?? !(time?.cron && !input.check),
      deadline: moment(input.deadline),
      deadlinePrompt: input.deadlinePrompt ?? "",
      until: moment(input.until),
      createdBy: input.createdBy ?? callerClient ?? caller,
    });
  };

  const change = async (watches: AgentWatchService, input: WatchInput): Promise<SavedWatch> => {
    if (!input.watchId) throw new Error("change needs watchId");
    if (input.source || input.account) {
      throw new Error("source and account cannot be changed: cancel the watch and create another");
    }
    const now = new Date();
    const timeZone = input.timeZone ?? DEFAULT_WATCH_TIME_ZONE;
    assertTimeZone(timeZone);
    const { watchId, prompt, label, once, deadlinePrompt } = input;
    const changes: ChangeWatchInput = { watchId };
    if (prompt !== undefined) changes.prompt = prompt;
    if (label !== undefined) changes.label = label;
    if (once !== undefined) changes.once = once;
    if (deadlinePrompt !== undefined) changes.deadlinePrompt = deadlinePrompt;
    if (namesTime(input)) changes.time = resolveWatchTime(input, now);
    if (input.check !== undefined) changes.check = input.check || null;
    // "" takes a moment away.
    for (const key of ["deadline", "until"] as const) {
      const value = input[key];
      if (value !== undefined) changes[key] = value ? resolveMoment(value, timeZone, now) : null;
    }
    return watches.change(changes);
  };

  const run = async (
    watches: AgentWatchService,
    input: WatchInput,
    context: PaseoToolExecutionContext | undefined,
  ): Promise<Partial<SavedWatch> & { watches?: AgentWatch[]; staleSince?: string | null }> => {
    switch (input.action) {
      case "create":
        return create(watches, input, context?.callerClient);
      case "change":
        return change(watches, input);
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
        "Reminders and watches: wake an agent (you, by default) with a prompt in its own chat when a time " +
        "comes, or when new mail, a WhatsApp message or a Slack mention or DM comes in, even if it is idle, " +
        "closed or on a host that restarted. One call sets it: " +
        '{action: "create", prompt: "Check the visa status and tell Vaibhav", label: "visa status", ' +
        'repeat: "daily 09:00"}. A `check` script can decide each time whether to wake you, and a ' +
        "`deadline` wakes you when nothing came. The skill agent-watch has examples to copy. n8n runs it, " +
        "and the user sees it on the agent and can stop it there. list also shows watches that are an n8n " +
        "workflow of their own; cancel stops any of them.",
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
