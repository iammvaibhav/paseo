import type { RelayDelivery } from "./agent-relay.js";
import type { FunctionDeclaration } from "./gemini-protocol.js";

export const READ_TRANSCRIPT_TOOL = "read_transcript";
export const ASK_AGENT_TOOL = "ask_agent";
export const TELL_AGENT_TOOL = "tell_agent";

const REPLY_LATER = "Its reply arrives later as a message starting with [Agent reply].";

/** What ask_agent and tell_agent return right away, so the voice model can say exactly that. */
export function relayDeliveryOutput(delivery: RelayDelivery): Record<string, unknown> {
  switch (delivery) {
    case "steered":
      return {
        status: "delivered",
        note: `The agent was working and took this into its current turn. Tell the user it is sent. ${REPLY_LATER}`,
      };
    case "started":
      return {
        status: "delivered",
        note: `The agent started on it. Tell the user it is sent. ${REPLY_LATER}`,
      };
    case "queued":
      return {
        status: "queued",
        note: `The agent is busy and cannot take messages mid-turn, so it gets this as soon as its current turn ends. Tell the user that. ${REPLY_LATER}`,
      };
  }
}

/** Gemini sometimes repeats a call; the repeat is answered without sending twice. */
export const DUPLICATE_RELAY_OUTPUT = {
  status: "delivered",
  note: "This was already sent a moment ago, so it was not sent twice.",
} as const;

export function liveVoiceToolDeclarations(): FunctionDeclaration[] {
  return [
    {
      name: READ_TRANSCRIPT_TOOL,
      description:
        "Read part of the agent's chat transcript, including its turn in progress, its thoughts and the text of pages it showed. Page 0 is the newest part, up to this moment; 1, 2, and so on are progressively older. Returns agentStatus (running, idle or needs permission) and hasOlder to say whether older pages exist.",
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
        "Send a question to the real coding agent behind this conversation and get its answer. Use it for deep thinking, for anything that needs the agent's tools (code, files, commands, git, tests), or when the user asks for the agent or the bigger model. For something the user wants the agent to know rather than answer, use tell_agent. The answer can take minutes and arrives on its own.",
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
    {
      name: TELL_AGENT_TOOL,
      description:
        "Pass on something the user wants the real coding agent to know now: feedback, a decision, an answer to the agent's question, or an instruction. Use it when the user says to tell the agent, let it know, or pass something on. The agent's reply can take minutes and arrives on its own.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          message: {
            type: "STRING",
            description:
              "What the user wants the agent to know, in the user's own words as far as possible, with the context the agent needs.",
          },
        },
        required: ["message"],
      },
    },
  ];
}
