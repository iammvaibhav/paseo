import type { RelayDelivery } from "./agent-relay.js";
import type { ScreenAnswer } from "./screen-requests.js";
import type { FunctionDeclaration } from "./voice-model.js";

export const SEND_TASK_TOOL = "send_task";
export const READ_TRANSCRIPT_TOOL = "read_transcript";
export const READ_SCREEN_TOOL = "read_screen";
export const SEARCH_CONVERSATIONS_TOOL = "search_conversations";
export const END_CALL_TOOL = "end_call";
export const OPEN_AGENT_TOOL = "open_agent";
export const SELECT_TAB_TOOL = "select_tab";

/** What send_task returns right away. The user sees that the agent works, so nothing is said. */
export function taskDeliveryOutput(task: number, delivery: RelayDelivery): Record<string, unknown> {
  const later = `Its answer comes later as a message that names task ${task}. Say nothing now.`;
  switch (delivery) {
    case "steered":
      return {
        status: "delivered",
        task,
        note: `The agent is working and took this into its current turn. ${later}`,
      };
    case "started":
      return { status: "delivered", task, note: `The agent started on it. ${later}` };
    case "queued":
      return {
        status: "queued",
        task,
        note: `The agent is busy and gets this as soon as its current turn ends. ${later}`,
      };
  }
}

/** The model sometimes repeats a call; the repeat is answered without sending twice. */
export const DUPLICATE_TASK_OUTPUT = {
  status: "delivered",
  note: "This was already sent a moment ago, so it was not sent twice. Say nothing now.",
} as const;

/** What the voice says about each outcome of open_agent and select_tab. */
const SCREEN_NOTES: Record<string, string> = {
  opened: "It is on their screen. Say its name, no more.",
  switched: "It is on their screen. Say its name, no more.",
  already_open: "It is on their screen already. Say so in a few words.",
  several: "Nothing was opened. Name these in a few words each and ask which one they mean.",
  none: "Nothing was opened, because nothing open matches. Say so. For tabs, name what is open.",
  nothing_to_go_back_to: "Nothing was opened: there is no earlier agent in this call. Say so.",
  no_workspace: "There are no tabs on their screen: no workspace is open there. Say so.",
  app_not_visible:
    "Nothing was opened: Paseo is in the background or the screen is locked. Say so.",
  opening_on_other_host:
    "It opens when you have said this one sentence: it is on that host, so a new call starts there that does not know this conversation.",
};
export const REPEATED_SCREEN_OUTPUT = { status: "already_done", note: "Say nothing now." };
const SCREEN_FAILED = "It did not open. Say so in one short sentence.";

export function screenOutput(answer: ScreenAnswer): Record<string, unknown> {
  const { callFollows: _callFollows, ...rest } = answer;
  return { ...rest, note: SCREEN_NOTES[answer.status] ?? SCREEN_FAILED };
}

/** `hasScreen`: the client in the call opens agents and tabs when it is asked to. */
export function liveVoiceToolDeclarations(hasScreen: boolean): FunctionDeclaration[] {
  return hasScreen ? [...TOOLS, ...SCREEN_TOOLS] : TOOLS;
}

const SCREEN_TOOLS: FunctionDeclaration[] = [
  {
    name: OPEN_AGENT_TOOL,
    description:
      "Open an agent on the screen of the device the user is calling from. The call then moves to that agent. Call it silently; say that it is open only after this returned opened. For several matches it returns their names: ask which one, then call again with the id.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description:
            'Words from its title, what it works on, its project or its host, as the user said them, such as "Wren" or "voice"; or an id this tool returned. Leave out words like "agent".',
        },
        status: {
          type: "STRING",
          description:
            'Only agents that are "running", "needs_you" (wait for the user) or "idle". Leave it out unless the user says so.',
        },
        archived: {
          type: "BOOLEAN",
          description: "Look in the archived agents instead. Only when the user asks for one.",
        },
        back: { type: "BOOLEAN", description: '"Go back": the agent that was open before.' },
      },
    },
  },
  {
    name: SELECT_TAB_TOOL,
    description:
      "Switch to a tab that is open in the workspace on the user's screen: an agent, a file, a terminal, a browser, the diff, a page. It opens nothing new and closes nothing. Give one of name, position or step. read_screen lists the open tabs. Call it silently.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        name: {
          type: "STRING",
          description:
            'The name on the tab or its kind, as the user said it: "README", "terminal", "diff".',
        },
        position: {
          type: "INTEGER",
          description:
            "Counted from the left, from 1. Negative counts from the right: -1 is the last.",
        },
        step: { type: "INTEGER", description: "1 for the next tab, -1 for the previous one." },
      },
    },
  },
];

const TOOLS: FunctionDeclaration[] = [
  {
    name: SEND_TASK_TOOL,
    description:
      "Send the agent a question, a task, or something the user wants it to know. The agent can do and find out almost anything: computers, browser, files, code, email, calendar, the web, other agents, and how things are going right now. Call it silently: say nothing before or after. Returns at once whether it was delivered; the answer arrives later on its own. One call per request.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        request: {
          type: "STRING",
          description:
            'The whole request as the user would write it to the agent, in their own words and as short as they said it, plus what the agent needs to understand it alone, such as what "it" refers to. Never "the user asks". Never add an approval, a decision or a detail the user did not give.',
        },
      },
      required: ["request"],
    },
  },
  {
    name: READ_TRANSCRIPT_TOOL,
    description:
      "Read pages of the agent's chat transcript, including its turn in progress, its thoughts and the text of pages it showed. Counted from the latest (the default), page 0 is the newest part, up to this moment, and higher pages are older; counted from the start, page 0 is how the conversation began and higher pages are later. Lines like [3 h ago] say how old what follows is. Returns the transcript in time order, hasMore to say whether a page beyond the furthest one asked for exists, agentStatus (running, idle or needs permission), openTasks (what you sent that has no answer yet), and screen: the pages, counted from the latest, that the user has on screen.",
    behavior: "BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        page: {
          type: "INTEGER",
          description: "One page to read; 0 (default) is the first page counted from `from`.",
        },
        pages: {
          type: "ARRAY",
          items: { type: "INTEGER" },
          description: "Several pages to read at once, up to three; replaces page.",
        },
        from: {
          type: "STRING",
          description:
            'Where page 0 is: "latest" (default) for the newest part, or "start" for the beginning of the conversation.',
        },
      },
    },
  },
  {
    name: READ_SCREEN_TOOL,
    description:
      "Read what the user has on screen in the agent's chat right now: from the top of their screen down, and the pages, counted from the latest, that hold it. atLatest is true when they are looking at the latest messages. tabs, when it is there, are the open tabs from left to right, with the active one marked.",
    behavior: "BLOCKING",
    parameters: { type: "OBJECT", properties: {} },
  },
  {
    name: SEARCH_CONVERSATIONS_TOOL,
    description:
      "Search this agent's whole chat, earlier voice calls included, for something said before. Finds words only, never what is true now. If nothing fits, send the question to the agent with send_task; for another agent's chat, do that right away.",
    behavior: "BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "A few words about the topic, as they were likely said.",
        },
        days_back: {
          type: "INTEGER",
          description: "Only look at the last so many days. Leave it out to search everything.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: END_CALL_TOOL,
    description:
      'Hang up. Only after the user clearly says goodbye or asks you to hang up, never on "stop", "okay", "thanks" or "got it". Say goodbye first, in a few words. The agent\'s answers to open tasks still arrive in the chat.',
    behavior: "NON_BLOCKING",
    parameters: { type: "OBJECT", properties: {} },
  },
];
