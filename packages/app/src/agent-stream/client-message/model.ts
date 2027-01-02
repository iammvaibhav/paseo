import type { StreamItem } from "@/types/stream";

/** What the folded row of a message from a client (an n8n flow, a bot) says. */
export interface ClientMessageLine {
  source: string;
  text: string;
  /** Pictures sent with the message, without the ones in a message it quotes. */
  imageCount: number;
}

/** More than any screen shows of one line. */
const MAX_LINE_CHARS = 400;
const UPLOADS = /\n+Uploaded file: [\s\S]*$/;
const UPLOADED_IMAGE =
  /^Uploaded file: (?!quoted-).*\n(?:(?!Uploaded file: ).*\n)*?MIME: image\//gm;

// COMPAT(clientMessageDisplay): added 2026-12-25, remove after 2027-06-25. A chat relay that does
// not say what to show (`display`) opens its prompts with "[WhatsApp: …]" and lines for the agent.
const RELAY_HEADER = /^\[([^:\]\n]{1,40}): [^\n]*\]\n/;
const RELAY_LINES = [
  /^context: \{[^\n]*\n/,
  /^your agent id: [^\n]*\n/,
  /^[^\n]*:\n<chat>\n[\s\S]*?\n<\/chat>\n/,
  /^[^\n]+ is replying to this message \([^\n]*?\): "[\s\S]*?"\n(?=Attached: |He attached |He sent a voice note |[^\n:]{1,60}: )/,
  /^Attached: [^\n]*\n/,
];
/** What came with the message and could not be passed on, said in place of its words. */
const RELAY_NOTE = /^He ((?:attached|sent) [^\n(]*?) \([^\n]*\n/;
const SPOKEN_BY = /^([^\n:]{1,60}?) \(voice note, transcribed\): /;

function relayedWords(body: string): string {
  let rest = body;
  for (const line of RELAY_LINES) rest = rest.replace(line, "");
  const note = RELAY_NOTE.exec(rest);
  const words = rest.replace(RELAY_NOTE, "").replace(SPOKEN_BY, "$1: ");
  return note && /^[^\n:]{1,60}:\s*$/.test(words) ? `${words.trim()} ${note[1]}` : words;
}

function oneLine(text: string): string {
  return text.slice(0, MAX_LINE_CHARS).replace(/\s+/g, " ").trim();
}

/** Null for anything but a message from a client. */
export function clientMessageLine(item: StreamItem): ClientMessageLine | null {
  if (item.kind !== "user_message" || item.sender?.kind !== "client") return null;
  const { sender, text } = item;
  const name = sender.title ?? sender.id;
  const imageCount = text.match(UPLOADED_IMAGE)?.length ?? 0;
  const { display } = sender;
  if (display) return { source: display.source ?? name, text: oneLine(display.text), imageCount };
  const body = text.replace(UPLOADS, "");
  const header = RELAY_HEADER.exec(body);
  return {
    source: header ? header[1]! : name,
    text: oneLine(header ? relayedWords(body.slice(header[0].length)) : body),
    imageCount,
  };
}
