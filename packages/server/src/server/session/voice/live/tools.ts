import type { FunctionDeclaration } from "./gemini-protocol.js";

export const READ_TRANSCRIPT_TOOL = "read_transcript";
export const ASK_AGENT_TOOL = "ask_agent";

export const ALREADY_ASKING_OUTPUT = {
  status: "already_asking",
  note: "Still waiting for the agent's answer to the earlier question; it arrives on its own.",
} as const;

export function needsPermissionOutput(what: string): Record<string, unknown> {
  return {
    status: "needs_permission",
    note: `The agent is waiting for the user to approve ${what} in Paseo.`,
  };
}

export function liveVoiceToolDeclarations(): FunctionDeclaration[] {
  return [
    {
      name: READ_TRANSCRIPT_TOOL,
      description:
        "Read part of the agent's chat transcript. Page 0 is the newest part, including anything since this voice session started; 1, 2, and so on are progressively older. Returns hasOlder to say whether older pages exist.",
      behavior: "BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          page: {
            type: "INTEGER",
            description: "Which page to read; 0 (default) is the newest, higher numbers are older.",
          },
        },
      },
    },
    {
      name: ASK_AGENT_TOOL,
      description:
        "Send a question to the real coding agent behind this conversation and get its answer. Use it for deep thinking, for anything that needs the agent's tools (code, files, commands, git, tests), or when the user asks for the agent or the bigger model. The answer can take minutes and arrives on its own.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          question: {
            type: "STRING",
            description:
              "The complete question for the agent, with the context it needs, written as the user would ask it.",
          },
        },
        required: ["question"],
      },
    },
  ];
}
