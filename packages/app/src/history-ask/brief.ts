import { buildAgentDeepLink } from "@getpaseo/protocol/agent-deep-link";
import type { HistorySearchRoots } from "./paths";
import type { HistoryAskScope } from "./scope";

export function buildHistoryAskBrief(input: {
  scope: HistoryAskScope;
  question: string;
  roots: HistorySearchRoots;
}): string {
  const question = input.question.trim();
  const scope = input.scope;
  const roots = input.roots;
  // Exact openable URL shape used by the Paseo client (History row open path).
  const exampleOpenUrl = buildAgentDeepLink({
    serverId: scope.serverId,
    agentId: "AGENT_ID_HERE",
  });

  const scopeLines = [
    `- Kind: \`${scope.kind}\``,
    `- Host (serverId): \`${scope.serverId}\``,
    `- Display name: ${scope.displayName}`,
  ];
  if (scope.projectId) {
    scopeLines.push(`- Project id: \`${scope.projectId}\``);
  }
  if (scope.workspaceId) {
    scopeLines.push(`- Workspace id: \`${scope.workspaceId}\``);
  }
  if (scope.workspaceIds.length > 0) {
    scopeLines.push(`- Workspace ids: ${scope.workspaceIds.map((id) => `\`${id}\``).join(", ")}`);
  }
  if (scope.cwds.length > 0) {
    scopeLines.push(`- Working directories (cwd):`);
    for (const cwd of scope.cwds) {
      scopeLines.push(`  - \`${cwd}\``);
    }
  } else {
    scopeLines.push(
      `- Working directories: **all on this host** (no cwd filter — host-wide search)`,
    );
  }

  const legacyPaseoLines =
    roots.paseoAgentDirs.length > 0
      ? roots.paseoAgentDirs.map((path) => `  - \`${path}/\``)
      : [
          "  - `~/.paseo/agents/{sanitized-cwd}/` — sanitize cwd by stripping the FS root and replacing path separators with `-`",
        ];
  const scopeQueryLines =
    roots.cwds.length > 0
      ? [
          `- This scope's rows: \`SELECT id, title, cwd, updated_at FROM agents WHERE cwd IN (${roots.cwds.map(sqlStringLiteral).join(", ")})\``,
        ]
      : [];

  const nativeLines: string[] = [
    "### OMP (Oh My Pi / Pi / OpenCode)",
    "- OMP session JSONL files live under `~/.omp/agent/sessions/` (and profile subdirs `~/.omp/profiles/*/agent/sessions/`).",
    "- OMP agent database lives at `~/.omp/agent/agent.db` (and `~/.omp/profiles/*/agent/agent.db`).",
    "- Follow `persistence` or native session handles into OMP session files to read full conversation history.",
    "### Claude",
    ...(roots.claudeProjectDirs.length > 0
      ? roots.claudeProjectDirs.map((path) => `- \`${path}/\``)
      : ["- `~/.claude/projects/{encoded-cwd}/` — non-alphanumeric chars → `-`"]),
    "### Grok",
    ...(roots.grokSessionDirs.length > 0
      ? roots.grokSessionDirs.map((path) => `- \`${path}/\``)
      : ["- `~/.grok/sessions/{encodeURIComponent(cwd)}/`"]),
    "### Codex",
    "- Codex sessions live under `~/.codex/sessions/` (date-partitioned rollout JSONL).",
    "- Prefer Paseo catalog `persistence` / runtime handles when available; otherwise search Codex session trees by timestamp and content.",
    "### Other providers",
    "- Use each provider's normal on-disk session layout when present.",
    "- Always cross-check against the Paseo agent catalog first.",
  ];

  const howToSearch = [
    "1. **Shortlist via Paseo catalog**",
    "   - Use tools to list agents with `includeArchived: true`.",
    "   - Filter by this scope:",
  ];

  if (scope.kind === "workspace" && scope.workspaceId) {
    howToSearch.push(
      `     - Prefer \`workspaceId === ${scope.workspaceId}\`, else match cwd \`${scope.cwds[0] ?? ""}\`.`,
    );
  } else if (scope.kind === "project") {
    howToSearch.push(
      "     - Keep agents whose `cwd` is in the project cwd list above, or whose `workspaceId` is in the workspace id list.",
    );
  } else {
    howToSearch.push("     - Host-wide: do not filter by cwd unless the question implies one.");
  }

  howToSearch.push(
    "   - Rank by title/keywords from the user question, recency (`lastActivityAt` / `updatedAt`), and provider.",
    "2. **Read transcripts**",
    "   - Read the matching agents' `record_json` from the catalog (their JSON files on an older daemon).",
    "   - Follow `persistence` / native handles into OMP / Claude / Codex / Grok / other native transcript files when needed.",
    "   - Skim logs and message text for answers — do not invent sessions that are not on disk.",
    "3. **Answer with clickable citations (required)**",
    "   - The user opens a past session by tapping a markdown link in your reply — same as clicking a row in History.",
    "   - For **every** matching session, emit exactly one markdown link:",
    "     `[Session title](paseo://h/<urlencoded-serverId>/agent/<urlencoded-agentId>)`",
    `   - This host's serverId is \`${scope.serverId}\`. Example URL (replace AGENT_ID_HERE with a real agent id):`,
    `     \`${exampleOpenUrl}\``,
    "   - Example line:",
    `     - [Implement webhooks](${exampleOpenUrl.replace("AGENT_ID_HERE", "agt_example123")})`,
    "   - Under each link: **cwd** + a short **snippet**.",
    "   - Never invent agent ids. If nothing matches, say so clearly.",
  );

  return [
    "# History Ask",
    "",
    "You are a **History Ask** agent. Your job is to search past Paseo agent sessions and native provider transcripts on this host to answer the user's question.",
    "",
    "## Operating rules",
    "",
    "- You run in **allow-all / unattended** mode so you can read freely without permission prompts.",
    "- Stay **read-only** with respect to the user's software projects: do **not** edit application code, open PRs, or change git state.",
    "- You may read files under Paseo home, provider session dirs, and the scoped working directories.",
    "- Prefer evidence from disk over speculation. Cite sources.",
    "",
    "## SCOPE",
    "",
    ...scopeLines,
    "",
    "## PASEO CATALOG",
    "",
    "Paseo keeps one row per agent in the `agents` table of `~/.paseo/paseo.db` (SQLite):",
    "",
    "- Columns: `id`, `provider`, `cwd`, `workspace_id`, `title`, `last_status`, `created_at`, `updated_at`, `last_activity_at`, `archived_at`, and `record_json`, the full record with labels, timestamps and often a persistence handle.",
    "- Open it read-only so the running daemon is not disturbed: `sqlite3 -readonly ~/.paseo/paseo.db`, or Python's `sqlite3.connect('file:<path>?mode=ro', uri=True)`.",
    ...scopeQueryLines,
    "- A daemon older than v0.23 has no `agents` table yet and keeps one JSON file per agent instead:",
    ...legacyPaseoLines,
    "",
    "## NATIVE TRANSCRIPT PATHS",
    "",
    ...nativeLines,
    "",
    "## HOW TO SEARCH",
    "",
    ...howToSearch,
    "",
    "## USER QUESTION",
    "",
    question || "(empty question)",
    "",
  ].join("\n");
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
