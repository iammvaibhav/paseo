import type { RelayDelivery } from "./agent-relay.js";
import type { FunctionDeclaration } from "./voice-model.js";

export const SEND_TASK_TOOL = "send_task";
export const READ_TRANSCRIPT_TOOL = "read_transcript";
export const READ_SCREEN_TOOL = "read_screen";
export const SEARCH_CONVERSATIONS_TOOL = "search_conversations";
export const END_CALL_TOOL = "end_call";

/** What send_task returns right away, so the voice model can say exactly that. */
export function taskDeliveryOutput(task: number, delivery: RelayDelivery): Record<string, unknown> {
  const later = `Its answer comes later as a message that names task ${task}. Confirm in a few words that it is sent, no more.`;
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
  note: "This was already sent a moment ago, so it was not sent twice.",
} as const;

export function liveVoiceToolDeclarations(): FunctionDeclaration[] {
  return [
    {
      name: SEND_TASK_TOOL,
      description:
        "Send the agent a question, a task, or something the user wants it to know. The agent can do and find out almost anything: computers, browser, files, code, email, calendar, the web, other agents, and how things are going right now. Returns at once whether it was delivered; the answer arrives later on its own. One call per request.",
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
        "Read what the user has on screen in the agent's chat right now: from the top of their screen down, and the pages, counted from the latest, that hold it. atLatest is true when they are looking at the latest messages.",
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
}
