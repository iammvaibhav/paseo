import { writeFile } from "node:fs/promises";
import { Command, Option } from "commander";
import { resolvePaseoHome } from "@getpaseo/server/daemon-control";
import {
  clockAt,
  listCalls,
  parseMoment,
  readSound,
  soundStop,
  soundStops,
  toWav,
  type TrackName,
  type VoiceCall,
} from "@getpaseo/server/voice-calls";

const HELP = `
Voice calls are logged and recorded on the host where they ran, for 7 days. Run this on that host.
Times are on the user's clock.

  $ paseo voice calls                            the calls kept here, and how often the sound stopped
  $ paseo voice calls show 3b32702d              every moment the sound stopped, and why
  $ paseo voice calls show 3b32702d --at 18:42   everything that happened around then
  $ paseo voice calls export 3b32702d --at 18:42:07 --file moment.wav
      the sound around then: microphone, voice model and what the app played, one channel each
`;
const TRACKS: TrackName[] = ["mic", "model", "played"];

interface MomentOptions {
  at?: string;
  window: string;
}

const print = (line: string) => process.stdout.write(`${line}\n`);
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function length(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function dateOf(call: VoiceCall): string {
  return call.startedAt.toLocaleDateString("en-CA", { timeZone: call.timeZone });
}

async function findCall(id: string): Promise<VoiceCall> {
  const found = (await listCalls(resolvePaseoHome())).filter((call) => call.id.startsWith(id));
  if (found.length === 1) return found[0]!;
  throw new Error(
    found.length === 0 ? `No call ${id} on this host` : `${id} fits ${found.length} calls`,
  );
}

function windowOf(call: VoiceCall, options: MomentOptions): { from: number; to: number } {
  if (!options.at) return { from: 0, to: call.durationMs + 1_000 };
  const around = Number(options.window) * 1_000;
  if (!(around > 0)) throw new Error("--window takes a number of seconds");
  const at = parseMoment(call, options.at);
  // A time without seconds means its whole minute.
  const isMinute = /^\d+:\d\d$/.test(options.at.trim());
  return { from: Math.max(0, at - around), to: at + (isMinute ? 60_000 : 0) + around };
}

async function runList(options: { json?: boolean }): Promise<void> {
  const calls = await listCalls(resolvePaseoHome());
  if (options.json) {
    const rows = calls.map(({ events: _events, ...call }, index) => ({
      ...call,
      stops: soundStops(calls[index]!).length,
    }));
    print(JSON.stringify(rows, null, 2));
    return;
  }
  if (calls.length === 0) print("No voice calls are kept on this host.");
  for (const call of calls) {
    print(
      `${call.id}  ${dateOf(call)} ${clockAt(call, 0).slice(0, 5)} (${call.timeZone})  ${length(call.durationMs)}  ${call.provider}  ${mb(call.bytes)}  sound stopped ${soundStops(call).length}×  ${call.agents.join(", ")}`,
    );
  }
}

async function runShow(id: string, options: MomentOptions & { json?: boolean }): Promise<void> {
  const call = await findCall(id);
  const { from, to } = windowOf(call, options);
  const events = call.events
    .map((event, index) => ({ event, why: soundStop(call.events, index) }))
    .filter(({ event, why }) => event.t >= from && event.t <= to && (options.at || why));
  if (options.json) {
    const rows = events.map(({ event, why }) => ({ clock: clockAt(call, event.t), ...event, why }));
    print(JSON.stringify(rows, null, 2));
    return;
  }
  print(
    `${call.id}  ${dateOf(call)} ${clockAt(call, 0)} to ${clockAt(call, call.durationMs)} (${call.timeZone})  ${call.provider}  ${call.agents.join(", ")}`,
  );
  if (events.length === 0)
    print(options.at ? "Nothing happened then." : "The sound never stopped.");
  for (const { event, why } of events) {
    const { t, ev, ...data } = event;
    const detail = Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : "";
    print(
      `${clockAt(call, t)}  ${options.at ? ev + detail : ""}${why ? `${options.at ? "\n            → " : ""}${why}` : ""}`,
    );
  }
}

async function runExport(
  id: string,
  options: MomentOptions & { file: string; track?: TrackName },
): Promise<void> {
  const call = await findCall(id);
  const { from, to } = windowOf(call, options);
  const sound = await readSound(call, from, Math.min(to, call.durationMs + 1_000));
  const names = options.track ? [options.track] : TRACKS;
  await writeFile(options.file, toWav(names.map((name) => sound[name])), { mode: 0o600 });
  print(`${options.file}: ${clockAt(call, from)} on, channels ${names.join(", ")}`);
}

export function createVoiceCommand(): Command {
  const voice = new Command("voice").description("Look into voice calls");
  const calls = voice
    .command("calls")
    .description("Find a voice call on this host and see why its sound stopped")
    .addHelpText("after", HELP)
    .option("--json", "Output JSON")
    .action((_options: unknown, command: Command) => runList(command.optsWithGlobals()));
  const withMoment = (command: Command) =>
    command
      .option("--at <time>", "18:42 or 18:42:07 on the user's clock, or +3:20 into the call")
      .option("--window <seconds>", "How much before and after", "10");
  withMoment(calls.command("show <id>"))
    .description("What happened in a call")
    .option("--json", "Output JSON")
    .action((id: string, _options: unknown, command: Command) =>
      runShow(id, command.optsWithGlobals()),
    );
  withMoment(calls.command("export <id>"))
    .description("The sound of a call as a WAV file only you can read")
    .requiredOption("--file <path>", "Where to write it")
    .addOption(new Option("--track <track>", "Only this side of the call").choices(TRACKS))
    .action((id: string, _options: unknown, command: Command) =>
      runExport(id, command.optsWithGlobals()),
    );
  return voice;
}
