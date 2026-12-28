import type { AgentWatch, AgentWatchesConfig } from "@getpaseo/protocol/agent-watches";
import { describeCron, nextCronRun } from "./cron.js";
import type { N8nItem, N8nNode, N8nRow, N8nRun, N8nWorkflow } from "./n8n-api.js";
import { DEFAULT_WATCH_TIME_ZONE } from "./watch-time.js";

/**
 * What n8n holds, read as agent watches:
 * - every row of the reminder hub's table and of the Gmail hub's table;
 * - every other workflow with a schedule or webhook that calls
 *   fleet_send_prompt with a fixed agent id (the agent-watch skill's templates,
 *   and workflows written by hand).
 */

/** Failed wake-ups in a row before a reminder counts as broken; the hub keeps trying. */
export const WAKE_FAILURES_BEFORE_PROBLEM = 3;
/** Both hubs run every minute; this long without a run means they stopped. */
const HUB_SILENT_AFTER_MS = 5 * 60_000;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

export interface N8nWatchState {
  workflows: N8nWorkflow[];
  timeRows: N8nRow[];
  mailRows: N8nRow[];
  busRows: N8nRow[];
  /** Newest finished run by workflow id, for every candidate and both hubs. */
  runs: ReadonlyMap<string, N8nRun | null>;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

function instant(value: unknown): string | null {
  const at = typeof value === "string" || typeof value === "number" ? new Date(value) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

/** The agents a workflow wakes: ids its nodes name as the prompt's target. */
function targetAgents(workflow: N8nWorkflow): string[] {
  const code = workflow.nodes.filter((node) => !node.disabled).flatMap(assignedStrings);
  const target = new RegExp(`\\bagent_?id\\b["']?\\s*[:=]\\s*["'](${UUID})["']`, "gi");
  return [...new Set(code.flatMap((line) => [...line.matchAll(target)].map((match) => match[1]!)))];
}

/** A node's strings, with an Edit Fields assignment written as `name: "value"`. */
function assignedStrings(node: N8nNode): string[] {
  const { assignments } = (node.parameters?.assignments ?? {}) as {
    assignments?: Array<{ name?: string; value?: unknown }>;
  };
  return [
    ...strings(node.parameters),
    ...(assignments ?? []).map(({ name, value }) =>
      /agent_?id$/i.test(name ?? "") ? `agentId: "${String(value)}"` : "",
    ),
  ];
}

const isTrigger = (node: N8nNode, type: string) => !node.disabled && node.type.endsWith(`.${type}`);

function wakesAgents(workflow: N8nWorkflow): boolean {
  return (
    !workflow.isArchived &&
    workflow.nodes.some(
      (node) => isTrigger(node, "scheduleTrigger") || isTrigger(node, "webhook"),
    ) &&
    workflow.nodes.some(
      (node) =>
        !node.disabled && strings(node.parameters?.tool).at(-1)?.endsWith("fleet_send_prompt"),
    )
  );
}

/** Workflows that are a watch of their own, so their last run is worth reading. */
export function findWatchWorkflows(
  workflows: readonly N8nWorkflow[],
  config: AgentWatchesConfig,
): N8nWorkflow[] {
  const hubs = new Set([config.timeHubWorkflowId, config.mailHubWorkflowId, config.busWorkflowId]);
  return workflows.filter(
    (workflow) =>
      !hubs.has(workflow.id) && wakesAgents(workflow) && targetAgents(workflow).length > 0,
  );
}

interface WorkflowSchedule {
  /** Null when cron cannot say it (every second week): then only `frequency` is known. */
  cron: string | null;
  frequency: string | null;
  /** Less than a day apart: a check, not a wake-up. */
  polls: boolean;
}

/** One interval of an n8n Schedule Trigger, with n8n's defaults for what it leaves out. */
function readInterval(interval: Record<string, unknown>): WorkflowSchedule {
  const number = (key: string, fallback: number) =>
    typeof interval[key] === "number" ? interval[key] : fallback;
  const minute = number("triggerAtMinute", 0);
  const hour = number("triggerAtHour", 0);
  const every = (count: number, unit: string, cron: string): WorkflowSchedule =>
    count === 1
      ? { cron, frequency: describeCron(cron), polls: false }
      : { cron: null, frequency: `Every ${count} ${unit}`, polls: false };
  switch (interval.field ?? "days") {
    case "seconds":
      return {
        cron: "* * * * *",
        frequency: `Every ${number("secondsInterval", 30)} seconds`,
        polls: true,
      };
    case "minutes": {
      const cron = `*/${number("minutesInterval", 5)} * * * *`;
      return { cron, frequency: describeCron(cron), polls: true };
    }
    case "hours": {
      const cron = `${minute} */${number("hoursInterval", 1)} * * *`;
      return { cron, frequency: describeCron(cron), polls: true };
    }
    case "weeks": {
      const days = Array.isArray(interval.triggerAtDay) ? interval.triggerAtDay : [0];
      return every(
        number("weeksInterval", 1),
        "weeks",
        `${minute} ${hour} * * ${days.join(",") || "0"}`,
      );
    }
    case "months":
      return every(
        number("monthsInterval", 1),
        "months",
        `${minute} ${hour} ${number("triggerAtDayOfMonth", 1)} * *`,
      );
    case "cronExpression": {
      const cron = String(interval.expression ?? "").replace(/^=/, "");
      const frequency = describeCron(cron);
      return {
        cron,
        frequency,
        polls: /^Every (minute|hour|\d+ (minutes|hours))$/.test(frequency ?? ""),
      };
    }
    default:
      return every(number("daysInterval", 1), "days", `${minute} ${hour} * * *`);
  }
}

function readSchedules(workflow: N8nWorkflow): WorkflowSchedule[] {
  return workflow.nodes
    .filter((node) => isTrigger(node, "scheduleTrigger"))
    .flatMap((node) => {
      const rule = node.parameters?.rule as
        | { interval?: Array<Record<string, unknown>> }
        | undefined;
      return (rule?.interval ?? [{}]).map(readInterval);
    });
}

function nextOf(cron: string | null, timeZone: string, now: number): string | null {
  if (!cron) return null;
  try {
    const next = nextCronRun(cron, timeZone, now);
    return next === null ? null : new Date(next).toISOString();
  } catch {
    // An expression n8n accepts and this parser does not still shows, without a time.
    return null;
  }
}

/**
 * The plain words set with the watch: a line "Paseo watch: <what it waits for>"
 * in a sticky note or a code comment, with an optional "Ends: <date>" line. The
 * agent-watch skill's templates write them; n8n's API does not return a
 * workflow's description.
 */
function readNote(workflow: N8nWorkflow): { label: string; endsAt: string | null } | null {
  for (const content of workflow.nodes.flatMap((node) => strings(node.parameters))) {
    const label = /^[#/\s]*Paseo watch:\s*(.+)$/m.exec(content)?.[1]?.trim();
    if (label) {
      return { label, endsAt: instant(/^[#/\s]*Ends:\s*(\S+)/m.exec(content)?.[1]) };
    }
  }
  return null;
}

function runProblem(run: N8nRun | null | undefined): string | null {
  return run && run.status !== "success" ? "The last run in n8n failed" : null;
}

function readWorkflow(
  workflow: N8nWorkflow,
  state: N8nWatchState,
  bus: N8nWorkflow | undefined,
  context: { now: number; url: (workflowId: string) => string },
): AgentWatch[] {
  const timeZone = text(workflow.settings?.timezone) ?? DEFAULT_WATCH_TIME_ZONE;
  const schedules = readSchedules(workflow);
  const run = state.runs.get(workflow.id);
  const note = readNote(workflow);
  const onBus = state.busRows.some((row) => row.workflow_id === workflow.id);
  const next = schedules
    .flatMap(({ cron }) => nextOf(cron, timeZone, context.now) ?? [])
    .sort()
    .at(0);
  let kind = schedules.some(({ polls }) => polls) ? "poll" : "time";
  if (schedules.length === 0) kind = "event";
  let problem = runProblem(run);
  if (!workflow.active) problem = "Switched off in n8n";
  else if (onBus && !bus?.active) problem = "The event bus in n8n is switched off";
  return targetAgents(workflow).map((agentId) => ({
    id: `flow:${workflow.id}`,
    agentId,
    kind,
    label: note?.label ?? workflow.name.replace(/^\[agent [^\]]*\]\s*/i, ""),
    instructions: null,
    createdAt: instant(workflow.createdAt),
    nextAt: workflow.active ? (next ?? null) : null,
    frequency: schedules.flatMap(({ frequency }) => frequency ?? []).join(", ") || null,
    timeZone: schedules.length > 0 ? timeZone : null,
    lastRunAt: run?.startedAt ?? null,
    endsAt: note?.endsAt ?? null,
    problem,
    url: context.url(workflow.id),
  }));
}

/** Why a hub cannot be trusted; null while it runs every minute without an error. */
function hubProblem(
  hub: N8nWorkflow | undefined,
  run: N8nRun | null | undefined,
  name: string,
  now: number,
): string | null {
  if (!hub || hub.isArchived || !hub.active) return `${name} in n8n is switched off`;
  if (runProblem(run)) return `${name} in n8n failed on its last run`;
  if (!run?.startedAt || now - Date.parse(run.startedAt) > HUB_SILENT_AFTER_MS) {
    return `${name} in n8n has stopped running`;
  }
  return null;
}

export function readTimeRow(row: N8nRow, problem: string | null, url: string | null): AgentWatch {
  const cron = text(row.cron);
  const failures = Number(row.attempts ?? 0);
  const wakeProblem =
    failures >= WAKE_FAILURES_BEFORE_PROBLEM
      ? `Could not wake the agent ${failures} times, still trying: ${text(row.last_error) ?? "unknown error"}`
      : null;
  return {
    id: `time:${row.watch_id}`,
    agentId: String(row.agent_id),
    kind: "time",
    label: text(row.label) ?? "Reminder",
    instructions: text(row.prompt),
    createdAt: instant(row.createdAt),
    nextAt: instant(row.next_at),
    frequency: cron ? describeCron(cron) : null,
    timeZone: text(row.time_zone),
    lastRunAt: instant(row.last_fired_at),
    endsAt: instant(row.ends_at),
    problem: wakeProblem ?? problem,
    url,
  };
}

/** Subscriptions whose Gmail search failed in the hub's last run, which itself reads as a success. */
function failedMailSearches(run: N8nRun | null | undefined): ReadonlySet<string> {
  // The hub's search node keeps the order of the watches it was given.
  const watches = run?.output?.["Watches to check"] ?? [];
  const searches = run?.output?.["Search Gmail"] ?? [];
  const failed = (item: N8nItem | undefined) => {
    const answer = strings(item?.json?.content).join("\n");
    return !answer.includes("Message ID: ") && !answer.includes("No messages found");
  };
  return new Set(
    watches.flatMap(({ json }, index) => (failed(searches[index]) ? [String(json?.sub_id)] : [])),
  );
}

export function readN8nWatches(
  state: N8nWatchState,
  config: AgentWatchesConfig,
  now: number,
): AgentWatch[] {
  const webUrl = (config.n8nWebUrl ?? config.n8nUrl).replace(/\/$/, "");
  const url = (workflowId: string) => `${webUrl}/workflow/${workflowId}`;
  const byId = new Map(state.workflows.map((workflow) => [workflow.id, workflow]));
  const hub = (workflowId: string, name: string) =>
    hubProblem(byId.get(workflowId), state.runs.get(workflowId), name, now);

  const timeProblem = hub(config.timeHubWorkflowId, "The reminder hub");
  const mailProblem = hub(config.mailHubWorkflowId, "The Gmail watch hub");
  const mailRun = state.runs.get(config.mailHubWorkflowId);
  const failedSearches = failedMailSearches(mailRun);
  const bus = config.busWorkflowId ? byId.get(config.busWorkflowId) : undefined;

  return [
    ...state.timeRows.map((row) => readTimeRow(row, timeProblem, url(config.timeHubWorkflowId))),
    ...state.mailRows.map(
      (row): AgentWatch => ({
        id: `mail:${row.sub_id}`,
        agentId: String(row.agent_id),
        kind: "mail",
        label: text(row.label) ?? `Mail matching ${row.query}`,
        instructions: text(row.instructions),
        createdAt: instant(row.createdAt),
        nextAt: null,
        frequency: null,
        timeZone: null,
        lastRunAt: mailRun?.startedAt ?? null,
        endsAt: instant(row.expires_at),
        problem:
          mailProblem ??
          (failedSearches.has(String(row.sub_id)) ? "The last mail search failed" : null),
        url: url(config.mailHubWorkflowId),
      }),
    ),
    ...findWatchWorkflows(state.workflows, config).flatMap((workflow) =>
      readWorkflow(workflow, state, bus, { now, url }),
    ),
  ].sort(
    (a, b) =>
      (a.nextAt ?? "9").localeCompare(b.nextAt ?? "9") ||
      (a.createdAt ?? "").localeCompare(b.createdAt ?? ""),
  );
}
