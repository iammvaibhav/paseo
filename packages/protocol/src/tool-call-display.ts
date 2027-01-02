import type { McpToolIdentity, ToolCallTimelineItem } from "./agent-types.js";
import { buildPaseoToolDisplay } from "./paseo-tool-presentation/index.js";
import { stripCwdPrefix } from "./path-utils.js";
import {
  getPaseoToolLeafName,
  isPaseoToolName,
  isSpeakToolName,
} from "./tool-name-normalization.js";

export type ToolCallDisplayInput = Pick<
  ToolCallTimelineItem,
  "name" | "status" | "error" | "metadata" | "detail"
> & {
  mcp?: McpToolIdentity;
  cwd?: string;
  /**
   * agentId → display name, resolved live by the caller (Mission Control
   * thread). Lets the fleet dispatch renderers ("Steered Name (host)",
   * "Spawned Name on host") join agent identity without the protocol layer
   * touching stores. Unknown ids fall back to the raw agentId.
   */
  agentNames?: Readonly<Record<string, string | undefined>>;
  /**
   * host string → display alias, resolved live by the caller (Mission Control
   * thread). Maps daemon-side values like "local" to the resolved host alias
   * (spec: never render "local" as a host chip).
   */
  resolveHost?: (host: string) => string;
  /** Title of the agent a Paseo call targets, when the caller knows it. */
  targetAgentTitle?: string;
};

export interface ToolCallDisplayModel {
  displayName: string;
  summary?: string;
  errorText?: string;
}

interface DetailDisplay {
  displayName?: string;
  summary?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function isWebSearchToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "web_search" ||
    lower === "websearch" ||
    lower === "web-search" ||
    lower.endsWith("_web_search") ||
    lower.endsWith("_websearch")
  );
}

// ---------------------------------------------------------------------------
// Fleet dispatch tools (Mission Control spec "Tool rendering"). The Commander
// calls these to route/steer/dispatch/search the fleet; each gets a pretty
// one-line badge instead of a raw tool name or JSON dump. `tag_message` is
// explicitly silent in normal (non-verbose) mode — the thread gates that; the
// display model only supplies a label for verbose mode.
// ---------------------------------------------------------------------------

const FLEET_DISPATCH_TOOLS: Record<string, true> = {
  fleet_send_prompt: true,
  fleet_list_agents: true,
  fleet_create_agent: true,
  create_agent: true,
  fleet_search: true,
  tag_message: true,
};

export function fleetToolLeafName(name: string): string | null {
  const trimmed = name.trim().toLowerCase();
  if (FLEET_DISPATCH_TOOLS[trimmed]) {
    return trimmed;
  }
  if (isPaseoToolName(trimmed)) {
    const leaf = getPaseoToolLeafName(trimmed);
    if (leaf && FLEET_DISPATCH_TOOLS[leaf]) {
      return leaf;
    }
  }
  return null;
}

/**
 * Fleet tool calls arrive with `detail: { type: "unknown", input: args,
 * output: result }`; the omp host-tool result carries structuredContent under
 * `output.details`. Older/orchestrator payloads keep args in `input` either
 * way.
 */
function readFleetToolInput(
  detail: ToolCallDisplayInput["detail"],
): Record<string, unknown> | null {
  return detail.type === "unknown" && isRecord(detail.input) ? detail.input : null;
}

function readFleetToolOutput(
  detail: ToolCallDisplayInput["detail"],
): Record<string, unknown> | null {
  if (detail.type !== "unknown" || !isRecord(detail.output)) {
    return null;
  }
  if (isRecord(detail.output.details)) {
    return detail.output.details;
  }
  return null;
}

function buildFleetSendPromptDisplay(
  input: ToolCallDisplayInput,
  toolInput: Record<string, unknown> | null,
): DetailDisplay {
  const rawHost = toolInput ? readString(toolInput.host) : undefined;
  const host = rawHost ? (input.resolveHost?.(rawHost) ?? rawHost) : undefined;
  const agentId = toolInput ? readString(toolInput.agentId) : undefined;
  const name = agentId ? (readString(input.agentNames?.[agentId]) ?? agentId) : undefined;
  const target = name ?? "agent";
  return {
    displayName: host ? `→ Steered ${target} (${host})` : `→ Steered ${target}`,
  };
}

function buildFleetListAgentsDisplay(toolOutput: Record<string, unknown> | null): DetailDisplay {
  const agents = toolOutput?.agents;
  const count = Array.isArray(agents) ? agents.length : null;
  return {
    displayName:
      count !== null
        ? `Checked fleet roster · ${count} ${count === 1 ? "agent" : "agents"}`
        : "Checked fleet roster",
  };
}

function buildFleetCreateAgentDisplay(
  input: ToolCallDisplayInput,
  leaf: string,
  toolInput: Record<string, unknown> | null,
  toolOutput: Record<string, unknown> | null,
): DetailDisplay {
  const rawHost =
    leaf === "fleet_create_agent" && toolInput ? readString(toolInput.host) : undefined;
  const host = rawHost ? (input.resolveHost?.(rawHost) ?? rawHost) : undefined;
  const agentId = toolOutput ? readString(toolOutput.agentId) : undefined;
  const name = agentId ? (readString(input.agentNames?.[agentId]) ?? agentId) : undefined;
  // The spawn's nature words the fallback label: `create_agent` is the
  // agent-scoped form ("creates your subagent"), so its fallback is "subagent"
  // rather than the generic "agent" — and when the resolved name IS that word,
  // collapse instead of doubling ("Spawned subagent subagent" never happens).
  const typeWord = leaf === "create_agent" ? "subagent" : "agent";
  const label = name && name.toLowerCase() !== typeWord ? name : typeWord;
  const summary =
    leaf === "create_agent"
      ? buildPaseoToolDisplay({
          toolName: input.name,
          mcp: input.mcp,
          detail: input.detail,
          targetAgentTitle: input.targetAgentTitle,
        })?.summary
      : undefined;
  return {
    displayName: host ? `Spawned ${label} on ${host}` : `Spawned ${label}`,
    ...(summary && summary !== label ? { summary } : {}),
  };
}

function buildFleetSearchDisplay(
  toolInput: Record<string, unknown> | null,
  toolOutput: Record<string, unknown> | null,
): DetailDisplay {
  const query = toolInput ? readString(toolInput.query) : undefined;
  const matches = toolOutput?.matches;
  const count = Array.isArray(matches) ? matches.length : null;
  const queryPart = query ? `Searched fleet: "${query}"` : "Searched fleet";
  return {
    displayName: count !== null ? `${queryPart} · ${count} matches` : queryPart,
  };
}

function buildTagMessageDisplay(toolInput: Record<string, unknown> | null): DetailDisplay {
  const agentIds = toolInput?.agentIds;
  const count = Array.isArray(agentIds) ? agentIds.length : null;
  return {
    displayName:
      count !== null ? `Tagged ${count} ${count === 1 ? "agent" : "agents"}` : "Tagged agents",
  };
}

function buildFleetToolDisplay(input: ToolCallDisplayInput, leaf: string): DetailDisplay | null {
  const toolInput = readFleetToolInput(input.detail);
  const toolOutput = readFleetToolOutput(input.detail);

  let base: DetailDisplay | null;
  switch (leaf) {
    case "fleet_send_prompt":
      base = buildFleetSendPromptDisplay(input, toolInput);
      break;
    case "fleet_list_agents":
      base = buildFleetListAgentsDisplay(toolOutput);
      break;
    case "create_agent":
    case "fleet_create_agent":
      base = buildFleetCreateAgentDisplay(input, leaf, toolInput, toolOutput);
      break;
    case "fleet_search":
      base = buildFleetSearchDisplay(toolInput, toolOutput);
      break;
    case "tag_message":
      base = buildTagMessageDisplay(toolInput);
      break;
    default:
      return null;
  }
  if (base === null || input.status !== "failed") {
    return base;
  }
  // A failed dispatch must READ as failed (live incident: a rejected
  // fleet_create_agent rendered a success-shaped header). Keep the tool
  // identity in the label, put the truncated error on the summary line, and
  // leave the full message to the expandable errorText.
  const message = (formatErrorText(input.error) ?? "Dispatch failed").trim();
  const truncated = message.length <= 100 ? message : `${message.slice(0, 97).trimEnd()}...`;
  return {
    displayName: base.displayName,
    summary: truncated.length > 0 ? `Failed: ${truncated}` : "Dispatch failed",
  };
}
function humanizeToolName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return name;
  }
  if (/[:./]/.test(trimmed) || trimmed.includes("__")) {
    return trimmed;
  }

  return trimmed
    .replace(/[._-]+/g, " ")
    .split(" ")
    .filter((segment) => segment.length > 0)
    .join(" ")
    .toLowerCase()
    .replace(/^./, (character) => character.toUpperCase());
}

function formatErrorText(error: unknown): string | undefined {
  if (error === null || error === undefined) {
    return undefined;
  }
  if (typeof error === "string") {
    return error;
  }
  if (isRecord(error) && typeof error.content === "string") {
    return error.content;
  }
  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return String(error);
  }
}

function buildFilePathDisplay(
  displayName: string,
  filePath: string,
  cwd: string | undefined,
): DetailDisplay {
  return {
    displayName,
    summary: stripCwdPrefix(filePath, cwd),
  };
}

function buildCanonicalDetailDisplay(input: ToolCallDisplayInput): DetailDisplay {
  switch (input.detail.type) {
    case "shell":
      return {
        displayName: "Run",
        summary: input.detail.command,
      };
    case "read":
      return buildFilePathDisplay("Read", input.detail.filePath, input.cwd);
    case "edit":
      return buildFilePathDisplay("Edit", input.detail.filePath, input.cwd);
    case "write":
      return buildFilePathDisplay("Write", input.detail.filePath, input.cwd);
    case "search": {
      const isWeb =
        input.detail.toolName === "web_search" ||
        isWebSearchToolName(input.name) ||
        Boolean(input.detail.webResults && input.detail.webResults.length > 0);
      return {
        displayName: isWeb ? "Web Search" : "Search",
        summary: input.detail.query,
      };
    }
    case "fetch":
      return {
        displayName: "Fetch",
        summary: input.detail.url,
      };
    case "worktree_setup":
      return {
        displayName: "Worktree setup",
        summary: input.detail.branchName,
      };
    case "sub_agent":
      return {
        displayName: readString(input.detail.subAgentType) ?? "Task",
        summary: readString(input.detail.description),
      };
    case "plain_text":
      return {
        summary: input.detail.label ?? firstLine(input.detail.text),
      };
    case "plan":
      return {
        displayName: "Plan",
      };
    case "unknown":
      return {};
    default:
      throw new Error("unreachable");
  }
}

// Oh My Pi's `eval` runs a code cell; its arguments carry the cell title and
// source. Without this the badge reads "Eval" with no hint of what ran.
function buildEvalSummary(detail: ToolCallDisplayInput["detail"]): string | undefined {
  if (detail.type !== "unknown" || !isRecord(detail.input)) {
    return undefined;
  }
  return readString(detail.input.title) ?? firstLine(readString(detail.input.code));
}

// Oh My Pi's `hub` is the agent-coordination and process-supervision tool
// (wait/send/start/logs/jobs/ps/cancel/stop/restart/inbox/list/describe).
// Without this the badge reads "Hub" with no hint of which op or ids ran.
interface HubSummaryFields {
  op?: string;
  ids: string[];
  name?: string;
  to?: string;
  from?: string;
  application?: string;
  args: string[];
  pattern?: string;
  text?: string;
  message?: string;
}

function readHubFields(input: Record<string, unknown>): HubSummaryFields {
  const ids = Array.isArray(input.ids)
    ? (input.ids as unknown[]).filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const args = Array.isArray(input.args)
    ? (input.args as unknown[]).filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const rawOp = readString(input.op);
  return {
    ...(rawOp ? { op: rawOp.trim().toLowerCase() } : {}),
    ids,
    ...(readString(input.name) ? { name: readString(input.name) } : {}),
    ...(readString(input.to) ? { to: readString(input.to) } : {}),
    ...(readString(input.from) ? { from: readString(input.from) } : {}),
    ...(readString(input.application) ? { application: readString(input.application) } : {}),
    args,
    ...(readString(input.pattern) ? { pattern: readString(input.pattern) } : {}),
    ...(readString(input.text) ? { text: readString(input.text) } : {}),
    ...(readString(input.message) ? { message: readString(input.message) } : {}),
  };
}

function joinHubParts(parts: (string | undefined)[]): string | undefined {
  const kept = parts.filter((p): p is string => Boolean(p && p.length > 0));
  return kept.length > 0 ? kept.join(" · ") : undefined;
}

function summarizeHubOp(fields: HubSummaryFields): string | undefined {
  const { op, ids, name, to, from, application, args, pattern, text, message } = fields;
  if (!op) {
    return joinHubParts([name, to ? `to ${to}` : undefined, application, pattern]);
  }
  if (op === "wait") {
    return joinHubParts([
      "wait",
      ids.length > 0 ? ids.join(", ") : name,
      from ? `from ${from}` : undefined,
    ]);
  }
  if (op === "send") {
    return joinHubParts(["send", to ? `to ${to}` : undefined, name, text ?? message]);
  }
  if (op === "start") {
    return joinHubParts(["start", name, application, args.length > 0 ? args.join(" ") : undefined]);
  }
  return summarizeHubProcessOp(op, fields);
}

function summarizeHubProcessOp(
  op: string,
  fields: Pick<HubSummaryFields, "ids" | "name" | "to">,
): string | undefined {
  const { ids, name, to } = fields;
  if (op === "stop" || op === "restart" || op === "logs" || op === "describe") {
    return joinHubParts([op, name]);
  }
  if (op === "cancel") {
    return joinHubParts(["cancel", ids.length > 0 ? ids.join(", ") : name]);
  }
  if (op === "ps" || op === "jobs" || op === "list" || op === "inbox") {
    return joinHubParts([op, name ?? (ids.length > 0 ? ids.join(", ") : undefined)]);
  }
  return joinHubParts([op, ids.length > 0 ? ids.join(", ") : name, to ? `to ${to}` : undefined]);
}

function buildHubSummary(detail: ToolCallDisplayInput["detail"]): string | undefined {
  if (detail.type !== "unknown" || !isRecord(detail.input)) {
    return undefined;
  }
  return summarizeHubOp(readHubFields(detail.input));
}

// The first non-blank line, cut to one row.
function firstLine(text: string | undefined): string | undefined {
  const line = text
    ?.split("\n")
    .find((candidate) => candidate.trim().length > 0)
    ?.trim();
  if (!line) {
    return undefined;
  }
  return line.length > 120 ? `${line.slice(0, 120)}...` : line;
}

// Tools without a canonical detail still say what they touched. omp tools carry a
// short intent (`i`); others name a path. Either beats a bare tool name.
function buildGenericUnknownSummary(input: ToolCallDisplayInput): string | undefined {
  if (input.detail.type !== "unknown" || !isRecord(input.detail.input)) {
    return undefined;
  }
  const args = input.detail.input;
  return (
    readString(args.headline) ??
    readString(args.i) ??
    readString(args.path) ??
    readString(args.file_path) ??
    readString(args.filePath) ??
    readString(args.url) ??
    readString(args.query)
  );
}

export type ToolHiveOperation = "find" | "call" | "script";

const TOOLHIVE_TOOL_PATTERN =
  /toolhive(?:__|_|\s*\/\s*)(find_tool|call_tool|execute_tool_script)$/i;
const TOOLHIVE_OPERATIONS: Record<string, ToolHiveOperation> = {
  find_tool: "find",
  call_tool: "call",
  execute_tool_script: "script",
};

/** Which ToolHive meta tool a call is, from its MCP tool name (`mcp__toolhive_find_tool`). */
export function toolHiveOperation(toolName: string): ToolHiveOperation | null {
  const match = toolName.trim().match(TOOLHIVE_TOOL_PATTERN);
  return match ? (TOOLHIVE_OPERATIONS[match[1]!.toLowerCase()] ?? null) : null;
}

// ToolHive's three meta tools front every shared MCP server; the row names what was
// searched, which tool ran, or why a script ran, not the meta tool.
function buildToolHiveDisplay(input: ToolCallDisplayInput): DetailDisplay | null {
  const op = toolHiveOperation(input.name);
  if (!op) return null;
  const args =
    input.detail.type === "unknown" && isRecord(input.detail.input) ? input.detail.input : {};
  if (op === "find") {
    return { displayName: "Find tool", summary: readString(args.tool_description) };
  }
  if (op === "call") {
    return { displayName: "Call tool", summary: readString(args.tool_name) };
  }
  return { displayName: "Tool script", summary: readString(args.reason) };
}

function buildUnknownDetailOverride(input: ToolCallDisplayInput): DetailDisplay {
  const lowerName = input.name.trim().toLowerCase();
  const toolHiveDisplay = buildToolHiveDisplay(input);
  if (toolHiveDisplay) {
    return toolHiveDisplay;
  }
  if (lowerName === "eval") {
    return {
      summary: buildEvalSummary(input.detail),
    };
  }
  if (lowerName === "hub") {
    return {
      displayName: "Hub",
      summary: buildHubSummary(input.detail),
    };
  }
  if (isWebSearchToolName(input.name)) {
    let summary: string | undefined;
    if (input.detail.type === "unknown" && isRecord(input.detail.input)) {
      summary =
        readString(input.detail.input.query) ??
        readString(input.detail.input.search_query) ??
        readString(input.detail.input.q) ??
        readString(input.detail.input.i);
    }
    return {
      displayName: "Web Search",
      ...(summary ? { summary } : {}),
    };
  }
  if (input.detail.type === "unknown" && lowerName === "task") {
    return {
      displayName: "Task",
      summary: isRecord(input.metadata) ? readString(input.metadata.subAgentActivity) : undefined,
    };
  }
  if (input.detail.type === "unknown" && lowerName === "thinking") {
    return {
      displayName: "Thought process",
    };
  }
  if (lowerName === "terminal") {
    return {
      displayName: "Terminal",
      summary: input.detail.type === "plain_text" ? readString(input.detail.label) : undefined,
    };
  }
  return { summary: buildGenericUnknownSummary(input) };
}

/** The label for a call that no catalog entry or detail names. */
function buildToolName(name: string, mcp: McpToolIdentity | undefined): string {
  // Speak is Paseo's voice tool and reads as its own action on every provider.
  if (mcp && !isSpeakToolName(mcp.tool)) {
    return `${mcp.server}.${mcp.tool}`;
  }
  return humanizeToolName(name);
}

function buildSharedPaseoDisplay(input: ToolCallDisplayInput, fleetLeaf: string | null) {
  // Fleet dispatch tools keep the Mission Control badge alongside any shared context.
  if (fleetLeaf) return null;
  return buildPaseoToolDisplay({
    toolName: input.name,
    mcp: input.mcp,
    detail: input.detail,
    targetAgentTitle: input.targetAgentTitle,
  });
}

export function buildToolCallDisplayModel(input: ToolCallDisplayInput): ToolCallDisplayModel {
  const errorText = input.status === "failed" ? formatErrorText(input.error) : undefined;
  const fleetLeaf = fleetToolLeafName(input.name);
  const paseoDisplay = buildSharedPaseoDisplay(input, fleetLeaf);
  if (paseoDisplay) {
    return {
      displayName: paseoDisplay.displayName,
      ...(paseoDisplay.summary ? { summary: paseoDisplay.summary } : {}),
      ...(errorText ? { errorText } : {}),
    };
  }
  const canonicalDisplay = buildCanonicalDetailDisplay(input);
  const fleetDisplay = fleetLeaf ? buildFleetToolDisplay(input, fleetLeaf) : null;
  const unknownDetailOverride = fleetDisplay ?? buildUnknownDetailOverride(input);
  const displayName =
    unknownDetailOverride.displayName ??
    canonicalDisplay.displayName ??
    buildToolName(input.name, input.mcp);
  const rawSummary = unknownDetailOverride.summary ?? canonicalDisplay.summary;
  // "Browser browser", "Eval eval": a summary that only repeats the tool name says nothing.
  const summary =
    rawSummary !== undefined &&
    humanizeToolName(rawSummary).toLowerCase() !== displayName.toLowerCase()
      ? rawSummary
      : undefined;

  return {
    displayName,
    ...(summary ? { summary } : {}),
    ...(errorText ? { errorText } : {}),
  };
}
