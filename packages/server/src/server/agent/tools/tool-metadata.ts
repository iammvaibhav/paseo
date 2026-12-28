import {
  BUILTIN_TOOL_GROUPS,
  type BuiltInToolGroup,
  type DaemonPermission,
} from "@getpaseo/protocol/messages";
import type { PaseoToolGroup, PaseoToolScope } from "./types.js";

export interface PaseoToolMetadata {
  readonly group: PaseoToolGroup;
  readonly scope: PaseoToolScope;
  readonly permission: DaemonPermission;
}

const BUILTIN_TOOL_GROUP_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_GROUPS);

export function isBuiltInToolGroup(group: PaseoToolGroup): group is BuiltInToolGroup {
  return BUILTIN_TOOL_GROUP_SET.has(group);
}

export function isToolAllowedInScope(
  toolScope: PaseoToolScope,
  catalogScope: "agent" | "top-level",
): boolean {
  return toolScope === "both" || toolScope === catalogScope;
}

export const BUILTIN_TOOL_METADATA = {
  // Voice (internal session-attached)
  speak: { group: "voice", scope: "agent", permission: "workspace.write" },

  // Browser automation (opt-in group, bound to agent workspace)
  browser_list_hosts: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_list_tabs: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_new_tab: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_snapshot: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_click: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_fill: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_wait: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_type: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_keypress: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_navigate: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_back: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_forward: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_reload: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_screenshot: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_upload: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_hover: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_select: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_drag: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_logs: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_evaluate: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_scroll: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_resize: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_close_tab: { group: "browser", scope: "agent", permission: "workspace.write" },

  // Orchestration (hosts, workspaces, agents, prompts, permissions, providers, scripts, terminals)
  list_hosts: { group: "orchestration", scope: "both", permission: "daemon.read" },
  create_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  list_workspaces: { group: "orchestration", scope: "both", permission: "workspace.read" },
  inspect_workspace: { group: "orchestration", scope: "both", permission: "workspace.read" },
  archive_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  rename_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  update_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  create_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  send_agent_prompt: { group: "orchestration", scope: "both", permission: "workspace.write" },
  subscribe_agent: { group: "orchestration", scope: "agent", permission: "workspace.read" },
  unsubscribe_agent: { group: "orchestration", scope: "agent", permission: "workspace.read" },
  list_agent_subscriptions: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  get_agent_status: { group: "orchestration", scope: "both", permission: "workspace.read" },
  get_agent_activity: { group: "orchestration", scope: "both", permission: "workspace.read" },
  list_agents: { group: "orchestration", scope: "both", permission: "workspace.read" },
  cancel_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  archive_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  kill_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  update_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  set_agent_mode: { group: "orchestration", scope: "both", permission: "workspace.write" },
  list_pending_permissions: { group: "orchestration", scope: "both", permission: "workspace.read" },
  respond_to_permission: { group: "orchestration", scope: "both", permission: "workspace.write" },
  list_providers: { group: "orchestration", scope: "both", permission: "daemon.read" },
  list_models: { group: "orchestration", scope: "both", permission: "daemon.read" },
  list_profiles: { group: "orchestration", scope: "both", permission: "daemon.read" },
  inspect_provider: { group: "orchestration", scope: "both", permission: "daemon.read" },
  list_workspace_scripts: { group: "orchestration", scope: "both", permission: "workspace.read" },
  start_workspace_script: { group: "orchestration", scope: "both", permission: "workspace.write" },
  stop_workspace_script: { group: "orchestration", scope: "both", permission: "workspace.write" },
  list_terminals: { group: "orchestration", scope: "both", permission: "workspace.read" },
  create_terminal: { group: "orchestration", scope: "both", permission: "workspace.write" },
  kill_terminal: { group: "orchestration", scope: "both", permission: "workspace.write" },
  capture_terminal: { group: "orchestration", scope: "both", permission: "workspace.read" },
  send_terminal_keys: { group: "orchestration", scope: "both", permission: "workspace.write" },

  // Fleet orchestration (fork): cross-host agent/workspace/project control, Mission Control,
  // transcripts, waits, reminders, callbacks, files, memory, pages, secure input, secret cards, file threads,
  // and fleet browser windows. They share the orchestration group: none of them has a purpose
  // the other groups cover, and the fleet browser must not depend on the (off-by-default)
  // browser group, which gates Paseo's own browser automation.
  report_status: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  fleet_list_hosts: { group: "orchestration", scope: "both", permission: "daemon.read" },
  fleet_plan_usage: { group: "orchestration", scope: "both", permission: "daemon.read" },
  fleet_list_models: { group: "orchestration", scope: "both", permission: "daemon.read" },
  fleet_list_agents: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_list_inventory: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_agent_status: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_get_agent_activity: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_get_transcript: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_wait_agent: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_wait_agents: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_create_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_send_prompt: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_cancel_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_kill_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_update_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_rename_agent_title: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  fleet_archive_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_unarchive_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_move_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_set_agent_notify: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_remind_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_cancel_reminder: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_list_reminders: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_create_project: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  fleet_rename_project: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  fleet_archive_project: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  fleet_rename_workspace: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.manage",
  },
  fleet_archive_workspace: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.manage",
  },
  fleet_unarchive_workspace: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.manage",
  },
  fleet_promote_workspace: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.manage",
  },
  fleet_ticketize_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  itsaplan_ticketize: { group: "orchestration", scope: "both", permission: "workspace.write" },
  fleet_read_image: { group: "orchestration", scope: "both", permission: "workspace.read" },
  fleet_upload_file: { group: "orchestration", scope: "both", permission: "workspace.write" },

  // Fleet memory
  fleet_playbook: { group: "orchestration", scope: "both", permission: "workspace.read" },
  memory_search: { group: "orchestration", scope: "both", permission: "workspace.read" },
  memory_get: { group: "orchestration", scope: "both", permission: "workspace.read" },
  memory_write: { group: "orchestration", scope: "both", permission: "workspace.write" },

  // Visual replies (pages), secure input, secret cards and threaded file comments
  show_page: { group: "orchestration", scope: "both", permission: "workspace.write" },
  preview_page: { group: "orchestration", scope: "both", permission: "workspace.write" },
  request_secure_input: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  release_secure_input: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  show_secret: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  revoke_secret: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  list_threads: { group: "orchestration", scope: "both", permission: "workspace.read" },
  reply_to_thread: { group: "orchestration", scope: "both", permission: "workspace.write" },
  comment_on_file: { group: "orchestration", scope: "both", permission: "workspace.write" },

  // Fleet browser windows (always-on Chrome the user can watch and take over)
  fleet_browser_list: { group: "orchestration", scope: "agent", permission: "workspace.read" },
  fleet_browser_open: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  fleet_browser_close: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  fleet_browser_handoff: { group: "orchestration", scope: "agent", permission: "workspace.write" },

  // Change request watching (PR/MR subscriptions)
  subscribe_change_request: {
    group: "changeRequests",
    scope: "agent",
    permission: "workspace.read",
  },
  unsubscribe_change_request: {
    group: "changeRequests",
    scope: "agent",
    permission: "workspace.read",
  },
} as const satisfies Record<string, PaseoToolMetadata>;

export type BuiltInToolName = keyof typeof BUILTIN_TOOL_METADATA;
