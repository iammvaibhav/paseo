// What a deploy owes the MacBook: the run included it, but it was offline or dropped off halfway.
// scripts/macbook-redeploy-watch.mjs starts `deploy.sh --pending` once the MacBook is back.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { DeployMode } from "./plan.ts";

export interface Pending {
  /** The commit that run shipped. The branch may have moved on since. */
  commit: string;
  mode: DeployMode;
  force: boolean;
  /** When the run that left it ended. */
  since: string;
  /** When the last attempt to deliver it started. Unset again when the MacBook was offline. */
  triedAt?: string;
}

/** How a run ended for the MacBook. "failed": it was there, and a step went wrong. */
export type Outcome = "left out" | "delivered" | "offline" | "failed";

export function outcomeFor(
  name: string,
  run: {
    planned: string[];
    /** Unreachable from the start, or lost on the way. */
    offline: string[];
    failed: string[];
  },
): Outcome {
  if (run.offline.includes(name)) return "offline";
  if (run.failed.includes(name)) return "failed";
  return run.planned.includes(name) ? "delivered" : "left out";
}

/** What is pending after a run. */
export function pendingAfter(run: {
  outcome: Outcome;
  /** What was pending before it. */
  previous: Pending | null;
  /** The run was there to deliver `previous`. */
  delivering: boolean;
  commit: string;
  mode: DeployMode;
  force: boolean;
  now: string;
}): Pending | null {
  const { outcome, previous, delivering, commit, mode, force, now } = run;
  if (outcome === "left out") return previous;
  if (outcome === "delivered") return null;
  if (delivering && previous) {
    // Nobody watches this run, so a failed one stays pending and is repeated later.
    return outcome === "failed" ? previous : { ...previous, triedAt: undefined };
  }
  // Whoever started the run sees that it failed. Repeating a broken build would not mend it.
  if (outcome === "failed") return null;
  return {
    commit,
    // An iOS-only run does not cancel a whole deploy that is still owed.
    mode: previous && previous.mode !== mode ? "all" : mode,
    force,
    since: now,
  };
}

export function readPending(file: string): Pending | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Pending) : null;
}

export function writePending(file: string, pending: Pending | null): void {
  if (!pending) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(`${file}.tmp`, `${JSON.stringify(pending, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}
