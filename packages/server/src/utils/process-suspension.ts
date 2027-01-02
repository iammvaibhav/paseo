/**
 * Tells background work that the process just came back from a suspension: a laptop's sleep, or
 * a dark wake in the middle of one.
 *
 * Node timers keep counting while macOS sleeps, so every timer that came due during the sleep
 * fires in the few seconds of each dark wake. Work started there (a `git fetch`, a GitHub poll,
 * an HTTP request) is frozen when the Mac sleeps again and times out on the next wake, which on
 * the Mac meant ~130 failed git/gh/itsaplan calls a day, every one of them spawned for nothing.
 *
 * Background timers report how late they fired. A timer that fires long after it was due ran in a
 * wake from sleep; for RESUME_SETTLE_MS after that, background work waits for a wake that lasts.
 * Lateness is measured against the timer's own due time, so fake timers in tests, which fire on
 * time, never look like a sleep.
 */

/** A timer this late was due while the process was not running (sleep, or a very long stall). */
const SUSPENSION_LATENESS_MS = 20_000;
/** Dark wakes last seconds; a wake still awake after this is one the user is using. */
export const RESUME_SETTLE_MS = 60_000;

let lastResumedAt = Number.NEGATIVE_INFINITY;

/**
 * Report that a background timer due at `dueAt` fired now. Returns true when it fired late enough
 * to mean the process was suspended, and starts the settle window.
 */
export function noteTimerFired(dueAt: number, now = Date.now()): boolean {
  if (now - dueAt <= SUSPENSION_LATENESS_MS) return false;
  lastResumedAt = Math.max(lastResumedAt, now);
  return true;
}

/** True during the first RESUME_SETTLE_MS after a resume, which covers every dark wake. */
export function isSettlingAfterResume(now = Date.now()): boolean {
  return now - lastResumedAt < RESUME_SETTLE_MS;
}

/** Milliseconds until the current resume has settled; 0 when it has. */
export function resumeSettleRemainingMs(now = Date.now()): number {
  return Math.max(0, RESUME_SETTLE_MS - (now - lastResumedAt));
}
