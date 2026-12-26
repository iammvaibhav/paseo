import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../../../atomic-file.js";

/**
 * How long calls with Grok lasted on this host. xAI does not say how voice counts against the
 * weekly Grok allowance, so the user compares these times with it.
 */

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;
const KEEP_MS = 60 * DAY_MS;

const UsageSchema = z.object({
  calls: z.array(z.object({ endedAt: z.number(), seconds: z.number() })),
});
type Usage = z.infer<typeof UsageSchema>;

function usageFile(paseoHome: string): string {
  return path.join(paseoHome, "grok-voice-usage.json");
}

async function readUsage(paseoHome: string): Promise<Usage> {
  try {
    return UsageSchema.parse(JSON.parse(await fs.readFile(usageFile(paseoHome), "utf8")));
  } catch {
    return { calls: [] };
  }
}

function weekSeconds(usage: Usage, now: number): number {
  return usage.calls
    .filter((call) => call.endedAt > now - WEEK_MS)
    .reduce((sum, call) => sum + call.seconds, 0);
}

let writes: Promise<unknown> = Promise.resolve();

/** Adds a call and returns the seconds of the last seven days, this one included. */
export function recordGrokVoiceCall(
  paseoHome: string,
  seconds: number,
  now: number = Date.now(),
): Promise<number> {
  const recorded = writes.then(async () => {
    const usage = await readUsage(paseoHome);
    const calls = usage.calls.filter((call) => call.endedAt > now - KEEP_MS);
    calls.push({ endedAt: now, seconds });
    await writeFileAtomic(usageFile(paseoHome), `${JSON.stringify({ calls })}\n`);
    return weekSeconds({ calls }, now);
  });
  writes = recorded.catch(() => undefined);
  return recorded;
}

/** "3 min 12 s", or "45 s" under a minute. */
export function formatCallLength(seconds: number): string {
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  return minutes > 0 ? `${minutes} min ${total % 60} s` : `${total} s`;
}
