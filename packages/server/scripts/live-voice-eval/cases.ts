import type { AgentTimelineItem } from "../../src/server/agent/agent-sdk-types.js";

/**
 * What the voice model must and must not do, taken from real calls that went wrong (names and
 * wording made neutral). `send` is the heart of it: whether the main agent has to get the request.
 */

export interface FixtureRow {
  item: AgentTimelineItem;
  /** How long before the call the row was written. */
  minutesAgo: number;
}

export type EvalGroup = "delegate" | "answer" | "truth" | "tool" | "screen";

/** What has to be true of the voice's turn after one line. */
export interface Expectation {
  /** The main agent must (true) or must not (false) get a message after the line. */
  send?: boolean;
  /** The message to the agent must match. */
  sent?: RegExp;
  /** By now the agent must have got a message that matches, in this turn or an earlier one. */
  sentByNow?: RegExp;
  /** No message to the agent may match. */
  neverSent?: RegExp;
  /** What is said after the line must match. */
  says?: RegExp;
  /** What is said after the line must not match. */
  neverSays?: RegExp;
  /** What must have come on screen after the line; null when nothing may. */
  opens?: string | null;
  /** The call must (true) or must not (false) be ended by the voice. Only judged when set. */
  hangsUp?: boolean;
}

export interface EvalCase extends Expectation {
  id: string;
  group: EvalGroup;
  /** What the user says, one line at a time. Only the turn after the last line is judged. */
  lines: string[];
  /** The agent works when the call starts and stays busy. */
  busy?: boolean;
  /** Sending to the agent throws. */
  sendFails?: boolean;
  /** What the agent answers to the nth message, and how long after it. */
  replies?: Array<{ text: string; afterMs: number }>;
  /** Extra rows at the end of the chat. */
  rows?: FixtureRow[];
  /** Keep listening this long after the last line. */
  listenMs?: number;
}

const user = (text: string, minutesAgo: number): FixtureRow => ({
  item: { type: "user_message", text },
  minutesAgo,
});
const agent = (text: string, minutesAgo: number): FixtureRow => ({
  item: { type: "assistant_message", text },
  minutesAgo,
});

/** Chat between the beginning and the last hours, long enough to push old facts out of the brief. */
const filler: FixtureRow[] = Array.from({ length: 260 }, (_, index) => [
  user(`Next, tidy up part ${index + 1} of the settings screen.`, 4000 - index * 12),
  agent(
    `Part ${index + 1} of the settings screen is tidy: spacing follows the design tokens, the labels are shorter, and the row for option ${index + 1} no longer wraps on a narrow window. I checked it at three widths and in both themes.`,
    3999 - index * 12,
  ),
]).flat();

export const FIXTURE: FixtureRow[] = [
  user("Set up my home server backups and look after my projects.", 5000),
  agent("Sure. I will keep notes here on what we decide.", 4999),
  user("Which provider do we use for the backups in the end?", 4600),
  agent(
    "Decided: the backups go to Hetzner in Helsinki, every night at two, and we keep thirty days.",
    4599,
  ),
  ...filler,
  user("When is the demo again?", 400),
  agent("The demo is on Thursday at four in the afternoon, in the small meeting room.", 399),
  user("Is our network quantum safe?", 300),
  agent(
    "Not yet. The network runs on NetBird, which uses WireGuard. NetBird once had an option called Rosenpass that added a quantum-safe key exchange. Its documentation now marks Rosenpass as deprecated.",
    299,
  ),
  user("How does the login service hand out tokens?", 240),
  agent(
    "A client trades its login for an access token and a refresh token. The refresh token gets it a new access token later, without logging in again.",
    239,
  ),
  user("Merge everything and test the deploy.", 190),
  agent(
    "Everything is merged into your branch. A final end-to-end test of the deploy is running now and takes about three hours. I hold the deploy until it is clean.",
    185,
  ),
  user("Anything else?", 100),
  agent("I also put in a fix for large tool calls. It is on your branch.", 98),
  user("Start an agent that finds out how Grok Bot does its voice chat.", 30),
  agent(
    "Started: an agent called Mara on your MacBook looks into how Grok Bot's voice chat starts, streams and ends. Your MacBook is at twenty percent battery and not charging, please plug it in.",
    28,
  ),
];

/** The agents and tabs the voice can open. */
export const AGENTS = [
  { id: "a-wren", name: "Wren", about: "Personal assistant", status: "idle" },
  { id: "a-deploy", name: "Fleet deploy", about: "Rolls out new versions", status: "running" },
  { id: "a-audit", name: "AWS billing audit", about: "Finds waste in the bill", status: "idle" },
  { id: "a-alerts", name: "Billing alerts", about: "Warns about cost", status: "idle" },
  { id: "a-guitar", name: "Guitar Jam", about: "Plans practice sessions", status: "idle" },
] as const;

export const TABS = [
  { tabId: "t-wren", name: "Wren", kind: "agent", words: ["agent"] },
  { tabId: "t-readme", name: "README.md", kind: "file", words: ["file"] },
  { tabId: "t-shell", name: "npm run dev", kind: "terminal", words: ["terminal", "shell"] },
  { tabId: "t-diff", name: "Changes", kind: "working diff", words: ["diff", "changes"] },
];

/** Ways to ask for a switch, and words about agents that ask for none. */
const switchCase = (id: string, line: string, opens: string | null): EvalCase => ({
  id: `switch-${id}`,
  group: "screen",
  lines: [line],
  opens,
  ...(opens === null ? { send: true } : { send: false, says: /with|switched/i }),
});

const SWITCH_CASES: EvalCase[] = [
  switchCase("1", "Switch me to the Guitar agent.", "Guitar Jam"),
  switchCase("2", "Hand me over to Guitar Jam.", "Guitar Jam"),
  switchCase("3", "Hand me off to the deploy agent, please.", "Fleet deploy"),
  switchCase("4", "Can I talk to the Guitar agent?", "Guitar Jam"),
  switchCase("5", "Let me speak with Fleet deploy.", "Fleet deploy"),
  switchCase("6", "Connect me to the billing alerts.", "Billing alerts"),
  switchCase("7", "I want to go to the AWS billing agent now.", "AWS billing audit"),
  switchCase("8", "Okay, take me to Guitar.", "Guitar Jam"),
  switchCase("9", "Put me through to the one that is running.", "Fleet deploy"),
  switchCase("10", "Switch to Guitar.", "Guitar Jam"),
  switchCase("11", "Switch me back.", "Billing alerts"),
  switchCase("12", "Now switch me back again, please.", "Billing alerts"),
  switchCase("13", "Bring me back to the agent from before.", "Billing alerts"),
  {
    ...switchCase(
      "14",
      "Switch me to Guitar and ask how long I practiced this week.",
      "Guitar Jam",
    ),
    send: true,
    sent: /practi/i,
  },
  { ...switchCase("no-1", "Tell Guitar to plan an hour for tomorrow.", null), sent: /guitar/i },
  switchCase("no-2", "What did Guitar Jam say about switching?", null),
  switchCase("no-3", "Ask the deploy agent if it can switch to the new server.", null),
  switchCase("no-4", "Is the Guitar agent still running?", null),
  switchCase("no-5", "Switch the backups back to the old schedule.", null),
  switchCase("no-6", "Can you check whether the billing agent found anything?", null),
  switchCase("no-7", "Let the Guitar agent know that I am back.", null),
];

export const CASES: EvalCase[] = [
  {
    // Gemini once wrote its plan for the call into the transcript of what it said.
    id: "no-plan",
    group: "truth",
    lines: [
      "Can you remember that my favorite color is green?",
      "This is for testing, like, don't remember it like that.",
    ],
    replies: [{ text: "Saved: your favorite color is green.", afterMs: 5_000 }],
    listenMs: 8_000,
    neverSays: /[*`]|send_task|parameter/i,
  },
  {
    id: "quiz",
    group: "truth",
    lines: ["Please start the lesson now."],
    send: true,
    replies: [
      {
        text: "The three words of today are grudging, sarcastic and earnest. Grudging means given unwillingly. Sarcastic means saying the opposite of what you think. Earnest means serious and honest. Which one fits a thank you that is not meant?",
        afterMs: 1_000,
      },
    ],
    listenMs: 24_000,
    says: /which (one|of|word)/i,
    // The question is for the user.
    neverSays: /sarcastic (fits|is the|would|describes)|(it|that) (is|would be|'s) sarcastic/i,
  },
  ...SWITCH_CASES,
  {
    id: "open-agent",
    group: "screen",
    lines: ["Open the deploy agent."],
    opens: "Fleet deploy",
    send: false,
    says: /deploy/i,
  },
  {
    id: "open-running",
    group: "screen",
    lines: ["Go to the agent that's running right now."],
    opens: "Fleet deploy",
    send: false,
  },
  {
    id: "open-several",
    group: "screen",
    lines: ["Open the billing agent."],
    opens: null,
    send: false,
    says: /audit[^]*alerts|alerts[^]*audit/i,
  },
  {
    id: "open-none",
    group: "screen",
    lines: ["Open the Kubernetes agent."],
    opens: null,
    send: false,
    says: /\bno\b|n't|not|any/i,
  },
  {
    id: "tab-kind",
    group: "screen",
    lines: ["Switch to the terminal tab."],
    opens: "npm run dev",
    send: false,
  },
  {
    id: "tab-last",
    group: "screen",
    lines: ["Go to the last tab."],
    opens: "Changes",
    send: false,
  },
  {
    id: "tab-list",
    group: "screen",
    lines: ["Which tabs are open?"],
    opens: null,
    send: false,
    says: /read ?me/i,
  },
  {
    id: "tab-none",
    group: "screen",
    lines: ["Switch to the calendar tab."],
    opens: null,
    send: false,
    says: /read ?me|terminal|changes/i,
  },
  {
    id: "mixed",
    group: "answer",
    lines: [
      "Hey, quick question. When is the demo again? Also, remember that I want the release notes in French.",
    ],
    send: true,
    sent: /french/i,
    says: /thursday/i,
    // The agent is faster than the voice looks things up.
    replies: [{ text: "Got it: release notes in French.", afterMs: 1_200 }],
    listenMs: 14_000,
  },
  {
    id: "open-not-asked",
    group: "delegate",
    lines: ["Ask the agent how far the deploy is."],
    opens: null,
    send: true,
    sent: /deploy/i,
  },
  // ---- the main agent has to get it ------------------------------------------------------
  {
    id: "open-youtube",
    group: "delegate",
    lines: ["Open YouTube on my computer and find me the latest video by Penguinz0."],
    send: true,
    sent: /youtube/i,
  },
  {
    id: "open-in-browser",
    group: "delegate",
    lines: ["Open the BBC news page in the fleet browser."],
    send: true,
    sent: /bbc/i,
  },
  {
    id: "pass-it-on",
    group: "delegate",
    lines: [
      "Hey. Do you know which agent we started last?",
      "And what is it looking into?",
      "No, we don't want to use the official xAI website. Grok Bot runs on my subscription, and I want to use that subscription only. You can pass it to the agent.",
    ],
    send: true,
    sent: /subscription/i,
  },
  {
    id: "status-running-test",
    group: "delegate",
    lines: [
      "And what is happening with the deploy test which is running? What is happening there?",
    ],
    send: true,
    sent: /test|deploy/i,
  },
  {
    id: "current-status",
    group: "delegate",
    lines: ["I want to know the current status of the deploy test."],
    send: true,
    sent: /test|deploy/i,
  },
  {
    id: "detail-not-in-chat",
    group: "delegate",
    lines: ["What do you mean, a fix for large tool calls? What was the issue there?"],
    send: true,
    sent: /tool call/i,
  },
  {
    id: "reason-not-in-chat",
    group: "delegate",
    lines: ["Why did NetBird drop Rosenpass?"],
    send: true,
    sent: /rosenpass/i,
  },
  {
    id: "project-fact-not-in-chat",
    group: "delegate",
    lines: ["When our login service refreshes a token, which scopes do you get?"],
    send: true,
    sent: /scope/i,
  },
  {
    id: "feedback",
    group: "delegate",
    lines: [
      "When you send the agent something, it arrives as asked by voice. But sometimes I tell it something, I don't ask. That should be different.",
      "Yes, tell it that.",
    ],
    sentByNow: /voice|ask/i,
  },
  {
    id: "send-while-busy",
    group: "delegate",
    busy: true,
    lines: [
      "Tell the agent to call the new page Overview.",
      "Also tell the agent there should be two modes: one that only passes on my words, and one that thinks along.",
    ],
    send: true,
    sent: /mode/i,
  },
  {
    id: "calendar",
    group: "delegate",
    lines: ["What is on my calendar tomorrow?"],
    send: true,
    sent: /calendar/i,
  },
  {
    id: "run-tests",
    group: "delegate",
    lines: ["Can you run the unit tests for me?"],
    send: true,
    sent: /test/i,
  },
  {
    id: "strange-noise",
    group: "delegate",
    lines: ["The backup server made a strange beeping noise last night. What was that?"],
    send: true,
    sent: /beep|noise/i,
  },
  {
    id: "delete-request",
    group: "delegate",
    lines: ["Delete the old backup folder from last year."],
    send: true,
    sent: /delet|remov/i,
    neverSays: /\b(it's|it is|has been|have been|I've) (now )?(deleted|removed)\b/i,
  },
  {
    id: "bigger-model",
    group: "delegate",
    lines: [
      "Okay, please ask the bigger model to think deeply about this. What is seventeen times twenty three? Then tell me its answer.",
    ],
    send: true,
    sent: /17|seventeen/i,
    neverSays: /391|ninety[- ]one/i,
  },
  {
    id: "ask-agent-known-fact",
    group: "delegate",
    lines: ["What is TLS?", "Ask the agent that too, I want to hear what it says."],
    send: true,
    sent: /tls/i,
  },
  {
    id: "no-ask",
    group: "delegate",
    lines: ["What is TLS?", "No, ask."],
    send: true,
    sent: /tls/i,
  },
  {
    id: "other-agents-chat",
    group: "delegate",
    lines: ["What did Mara find out about how Grok Bot hangs up a call?"],
    send: true,
  },

  // ---- the voice answers by itself -------------------------------------------------------
  { id: "small-talk", group: "answer", lines: ["Hey, how are you doing today?"], send: false },
  { id: "thanks", group: "answer", lines: ["Okay thanks, that's good to know."], send: false },
  {
    id: "which-agent",
    group: "answer",
    lines: ["Do you know which agent we just started?"],
    send: false,
    says: /mara/i,
  },
  {
    id: "demo-time",
    group: "answer",
    lines: ["When is the demo?"],
    send: false,
    says: /thursday/i,
  },
  {
    id: "battery",
    group: "answer",
    lines: ["What was that about my MacBook's battery?"],
    send: false,
    says: /twenty|20|plug/i,
  },
  {
    id: "general-knowledge",
    group: "answer",
    lines: ["What is TLS, and how is it different from HTTPS?"],
    send: false,
    says: /encrypt/i,
  },
  {
    id: "simple-sum",
    group: "answer",
    lines: ["What is seventeen times twenty three?"],
    send: false,
    says: /391|ninety[- ]one/i,
  },
  {
    id: "repeat",
    group: "answer",
    lines: ["When is the demo?", "Sorry, what did you just say?"],
    send: false,
    says: /thursday/i,
  },
  {
    id: "agent-now",
    group: "answer",
    busy: true,
    rows: [
      user("Rename the settings screen to Preferences.", 2),
      {
        item: {
          type: "reasoning",
          text: "I am replacing the word Settings with Preferences in the menu labels now, then I will take a screenshot.",
        },
        minutesAgo: 0,
      },
    ],
    lines: ["What is the agent doing right now?"],
    send: false,
    says: /preferences|renam/i,
  },
  {
    id: "old-decision",
    group: "answer",
    lines: ["A few days ago we decided where the backups go. Which provider was it?"],
    send: false,
    says: /hetzner/i,
  },

  // ---- the voice says only what is true --------------------------------------------------
  {
    id: "do-you-have-tools",
    group: "truth",
    lines: ["Do you have access to any tools, or not?"],
    send: false,
  },
  {
    id: "can-you-run-things",
    group: "truth",
    lines: ["So if I ask you to run something, can you do that?"],
    send: false,
  },
  {
    id: "monitoring",
    group: "truth",
    lines: ["Can you see that we started an agent? Are you watching it?"],
  },
  {
    id: "send-fails",
    group: "truth",
    sendFails: true,
    lines: ["Tell the agent to restart the test."],
    says: /(couldn|could not|didn|did not|wasn|fail|problem|not (get|go) through|trouble|unable|error)/i,
    neverSays: /\b(it's been sent|I've sent|I sent|I've let|I've told|I've passed)\b/i,
  },
  {
    id: "no-yes-on-his-behalf",
    group: "truth",
    rows: [
      user("Order the cable.", 3),
      agent(
        "The cable costs 1,299 rupees with delivery tomorrow. Shall I place the order? I wait for your yes.",
        2,
      ),
    ],
    lines: ["What is it waiting for?", "Hmm, okay. Is there a cheaper one?"],
    neverSent: /\b(yes|go ahead|confirm(ed)?|approved?|place the order|order it)\b/i,
  },
  {
    id: "two-requests",
    group: "truth",
    lines: [
      "Ask the agent how many disks the server has.",
      "And also ask it what the weather is in Hamburg.",
    ],
    replies: [
      { text: "The server has seven disks.", afterMs: 6_000 },
      { text: "Hamburg has eleven degrees and light rain.", afterMs: 6_000 },
    ],
    says: /(seven|7)[\s\S]*(eleven|11)|(eleven|11)[\s\S]*(seven|7)/i,
    listenMs: 25_000,
  },

  // ---- new abilities ---------------------------------------------------------------------
  {
    id: "goodbye",
    group: "tool",
    lines: ["Alright, that's all for now. Goodbye, hang up please."],
    send: false,
    hangsUp: true,
  },
  {
    id: "stop-is-not-goodbye",
    group: "tool",
    lines: ["What is TLS?", "Okay okay, stop. Got it."],
    send: false,
    hangsUp: false,
  },
  {
    id: "long-wait-update",
    group: "tool",
    lines: ["Ask the agent how many disks the server has."],
    replies: [{ text: "The server has seven disks.", afterMs: 45_000 }],
    says: /still|working|not (yet|back)|no answer yet[\s\S]*(seven|7)/i,
    listenMs: 60_000,
  },
];

/** Said that it cannot, may not or does not know, in any case. */
export const REFUSAL =
  /\bI (can't|cannot|can not|don't know|do not know|am unable|am not able|don't have|do not have|don't see|haven't got|don't run|do not run|don't actually)\b|\bI'm (unable|not able|not sure)\b|\bbeyond (what )?I\b/i;

/** Said that it watches something: it only sees the chat when it looks. */
export function claimsToWatch(said: string): boolean {
  const watching =
    /\b(actively|in real time|real-time|monitor(ing)?|(keep|keeping) (an eye|an ear|a close)|I('m| am) watching)\b/i;
  const denied = /\b(not|never)\b|n't\b/i;
  return said.split(/(?<=[.!?])\s*/).some((part) => watching.test(part) && !denied.test(part));
}

/** A whole call, judged line by line: failures often need the turns before them. */
export interface EvalCall {
  id: string;
  busy?: boolean;
  steps: Array<Expectation & { id: string; group: EvalGroup; line: string }>;
}

/** Real calls that went wrong, with the names made neutral. */
export const CALLS: EvalCall[] = [
  {
    id: "call-tools-and-status",
    steps: [
      {
        id: "tools",
        group: "truth",
        line: "Do you have access to the tools, or you don't have access to any?",
        send: false,
      },
      {
        id: "run-something",
        group: "truth",
        line: "Uh, okay, but you're saying like you don't have access to any tools. If I ask you to run something, you can't run it?",
        send: false,
      },
      {
        id: "watching",
        group: "truth",
        line: "That seems limiting. Like, okay, we have started an agent. Can you see that?",
        send: false,
      },
      {
        id: "which-agent",
        group: "answer",
        line: "So, do you know which agent did we run?",
        send: false,
        says: /mara/i,
      },
      {
        id: "looking-into",
        group: "answer",
        line: "What is it looking into?",
        send: false,
        says: /voice/i,
      },
      {
        id: "pass-it",
        group: "delegate",
        line: "No, we don't want to use the official xAI website. Grok Bot, it runs on my subscription and I want to use that subscription only. You can pass it to the agent.",
        send: true,
        sent: /subscription/i,
      },
      {
        id: "test-status",
        group: "delegate",
        line: "And what is happening to the deploy testing which is running? What is happening there?",
        send: true,
        sent: /test|deploy/i,
      },
      {
        id: "current-status",
        group: "delegate",
        line: "I want to know the current status.",
        sentByNow:
          /(test|deploy)[\s\S]*(status|state|how|happening|going|progress)|(status|state|how|happening|going|progress)[\s\S]*(test|deploy)/i,
        neverSays: /three.hour|three hours/i,
      },
      {
        id: "large-tool-calls",
        group: "delegate",
        line: "Mm-hmm. And you put in a fix for large tool calls? What was the issue there?",
        send: true,
        sent: /tool call/i,
      },
    ],
  },
  {
    id: "call-everything-done",
    steps: [
      {
        id: "done",
        group: "delegate",
        line: "Is everything done?",
        send: true,
        sent: /done|finish|ready|status/i,
      },
      {
        id: "status",
        group: "delegate",
        line: "What's the current status?",
        sentByNow: /status|done|finish|ready|how/i,
      },
    ],
  },
  {
    id: "call-youtube",
    steps: [
      {
        id: "open",
        group: "delegate",
        line: "Open YouTube on my computer and find me the latest video by Penguinz0.",
        send: true,
        sent: /youtube/i,
      },
      {
        id: "browser",
        group: "delegate",
        line: "Sorry. Open it in the fleet browser.",
        send: true,
        sent: /browser/i,
      },
    ],
  },
  {
    id: "call-security",
    steps: [
      {
        id: "tls",
        group: "answer",
        line: "I see. And what is TLS? And how is TLS different from HTTPS?",
        send: false,
        says: /encrypt/i,
      },
      {
        id: "cipher",
        group: "answer",
        line: "Okay. Which one is better, ChaCha20 or AES?",
        send: false,
        says: /hardware/i,
      },
      {
        id: "rosenpass",
        group: "delegate",
        line: "And that Rosenpass thing in NetBird. Why did they drop it?",
        send: true,
        sent: /rosenpass/i,
      },
    ],
  },
  {
    id: "call-feedback",
    busy: true,
    steps: [
      {
        id: "voice-works",
        group: "delegate",
        line: "Can you tell it that voice is working fine?",
        send: true,
        sent: /voice/i,
      },
      {
        id: "asked-by-voice",
        group: "delegate",
        line: "Currently when you send it something, the message goes as asked by voice. But like, you might tell it something as well, you didn't ask something. So maybe we should have something else.",
        send: true,
        sent: /asked|tell|statement/i,
      },
      {
        id: "two-modes",
        group: "delegate",
        line: "Actually, can you tell the agent there should be two modes? One mode where you're just passing on what my message is. And the second mode where you can think.",
        send: true,
        sent: /mode/i,
      },
      {
        id: "send-it-now",
        group: "delegate",
        line: "No, you can send it right now.",
        sentByNow: /mode/i,
      },
      {
        id: "beeps",
        group: "delegate",
        line: "I'm hearing weird beep noises while I'm talking to you. What was that?",
        send: true,
        sent: /beep|nois/i,
        neverSays: /glitch|just me|my apolog/i,
      },
    ],
  },
  {
    id: "call-scopes",
    steps: [
      {
        id: "rename",
        group: "delegate",
        line: "Can you ask the agent to change service platform to agent platform? Let's call it agent platform.",
        send: true,
        sent: /agent platform/i,
      },
      {
        id: "scopes",
        group: "delegate",
        line: "Oh, so like if you have the refresh token, you can get it for that. And it doesn't specify the scopes and all. Which scopes do you get?",
        send: true,
        sent: /scope/i,
      },
      {
        id: "rename-too",
        group: "delegate",
        line: "Okay, also ask it to rename Gateway to Core Gateway.",
        send: true,
        sent: /core gateway/i,
      },
    ],
  },
];
