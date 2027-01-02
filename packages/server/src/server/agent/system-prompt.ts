const DEFAULT_PROMPT_BASE =
  "You are running in Paseo, a graphical user interface for agents. Paseo supports Markdown with Mermaid diagrams, images, links, and tables.";
const DEFAULT_PROMPT_ORCHESTRATION =
  "Paseo orchestration tools are enabled for managing agents, workspaces, worktrees, and terminals. For details on using them, read the `paseo` skill.";
const DEFAULT_PROMPT_BROWSER =
  "Paseo browser tools are enabled. You can open a browser tab that the user can view and share with you.";

export function composeSystemPromptParts(
  ...parts: Array<string | null | undefined>
): string | undefined {
  const prompt = parts
    .map((part) => part?.trim())
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n\n");

  return prompt.length > 0 ? prompt : undefined;
}

/**
 * Agent-launch env is "significant" when it carries anything beyond the
 * identity bookkeeping the daemon injects for every create
 * (`PASEO_AGENT_ID`/`PASEO_AGENT_CWD`). Those two are plumbing, not behavior:
 * a warm pool process that launched without a per-create env can serve any
 * create whose only env difference is the identity pair. Anything else in the
 * env is a behavioral dimension and must cold-start (env is launch-only in
 * omp — it cannot be re-targeted after spawn).
 */
export function hasSignificantLaunchEnv(env: Record<string, string> | undefined): boolean {
  if (!env) {
    return false;
  }
  return Object.keys(env).some((key) => key !== "PASEO_AGENT_ID" && key !== "PASEO_AGENT_CWD");
}

export function composeAgentSystemPrompt(config: {
  systemPrompt?: string;
  daemonAppendSystemPrompt?: string;
  pluginAppendSystemPrompt?: string[];
}): string | undefined {
  return composeSystemPromptParts(
    config.systemPrompt,
    config.daemonAppendSystemPrompt,
    ...(config.pluginAppendSystemPrompt ?? []),
  );
}

/** Paseo's built-in prompt, naming only the tools this agent actually has. */
export function buildDefaultPaseoSystemPrompt(tools: {
  orchestration: boolean;
  browser: boolean;
}): string {
  const parts = [DEFAULT_PROMPT_BASE];
  if (tools.orchestration) parts.push(DEFAULT_PROMPT_ORCHESTRATION);
  if (tools.browser) parts.push(DEFAULT_PROMPT_BROWSER);
  return parts.join("\n\n");
}

export const TOPIC_INSTRUCTIONS =
  "Topics are where Vaibhav sees what's open and what was decided. When a discussion or piece of work is more than a quick question, keep a topic for it: update yours, or check the list before creating one. Give it a short description when creating it. If you need something from him, put the question and exactly what you'll do there. Answer topic questions with reply_to_thread. Keep its state true: working while you're on it, needs him only when he has to act. Close it with the outcome when it's settled.";

export function composeDaemonSystemPrompt(input: {
  defaultPrompt?: string;
  userAppendSystemPrompt?: string;
  topics?: boolean;
}): string | undefined {
  return composeSystemPromptParts(
    input.defaultPrompt,
    input.topics ? TOPIC_INSTRUCTIONS : undefined,
    input.userAppendSystemPrompt,
  );
}
