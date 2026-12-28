import assert from "node:assert/strict";
import { test } from "node:test";
import { nextCronRun } from "../../packages/server/src/server/agent-watches/cron.ts";
import { buildReminderHub, dueNow, whatNext } from "./reminder-hub.mjs";

const NOW = Date.parse("2026-12-28T14:30:00Z");
const row = (values = {}) => ({
  watch_id: "abc",
  agent_id: "5f3c0f4e-9b2a-4d6c-8e7a-1b2c3d4e5f6a",
  label: "visa status",
  prompt: "Check the visa status",
  next_at: "2026-12-28T14:29:30.000Z",
  cron: "",
  time_zone: "Asia/Kolkata",
  ends_at: "",
  attempts: 0,
  last_attempt_at: "",
  ...values,
});
const ok = { content: [{ type: "text", text: 'success=true\n\n{"success":true}' }] };
const next = (values, answer, now = NOW) =>
  whatNext([{ row: row(values), answer }], now, nextCronRun)[0];

test("picks the due rows, and says the same thing on every retry", () => {
  const due = dueNow([row(), row({ next_at: "2026-12-28T14:31:00.000Z" })], NOW);
  assert.equal(due.length, 1);
  assert.match(due[0].send_args.prompt, /due 28 Dec 2026, 19:59 Asia\/Kolkata/);
  const retry = dueNow(
    [row({ attempts: 3, last_attempt_at: "2026-12-28T14:32:00Z" })],
    NOW + 180_000,
  );
  assert.deepEqual(retry[0].send_args, due[0].send_args);
});

test("after ten failures it tries every ten minutes", () => {
  const failed = row({ attempts: 10, last_attempt_at: "2026-12-28T14:25:00.000Z" });
  assert.equal(dueNow([failed], NOW).length, 0);
  assert.equal(dueNow([failed], NOW + 5 * 60_000).length, 1);
});

test("a one-off goes away, a repeating one moves on past what it missed", () => {
  assert.equal(next({}, ok).action, "delete");
  // Due three days ago while its host slept: one wake-up, then tomorrow.
  const late = next({ cron: "0 9 * * *", next_at: "2026-12-25T03:30:00.000Z", attempts: 7 }, ok);
  assert.equal(late.next_at, "2026-12-29T03:30:00.000Z");
  assert.equal(late.attempts, 0);
  assert.equal(late.was_due, "2026-12-25T03:30:00.000Z");
  assert.equal(
    next({ cron: "0 9 * * *", ends_at: "2026-12-28T18:29:00.000Z" }, ok).action,
    "delete",
  );
});

test("a failed wake-up keeps its due time and is reported once", () => {
  for (const answer of [
    { error: { message: "timeout" } },
    { content: [{ type: "text", text: 'Host "macbook" is unreachable' }] },
    {},
  ]) {
    const kept = next({ attempts: 1 }, answer);
    assert.equal(kept.action, "update");
    assert.equal(kept.next_at, row().next_at);
    assert.equal(kept.attempts, 2);
    assert.ok(kept.last_error);
    assert.equal(kept.alert, "");
  }
  const alerts = Array.from({ length: 8 }, (_, attempts) => next({ attempts }, {}).alert);
  assert.deepEqual(alerts.map(Boolean), [false, false, false, false, true, false, false, false]);
});

test("the workflow's code nodes stand alone", () => {
  const { nodes } = buildReminderHub();
  const run = (name, input, others) =>
    new Function("$input", "$", nodes.find((node) => node.name === name).parameters.jsCode)(
      { all: () => input.map((json) => ({ json })) },
      (other) => ({ all: () => others[other].map((json) => ({ json })) }),
    );
  const due = run("Due now", [row({ cron: "0 9 * * *" })], {});
  const after = run("What next", [ok], { "Due now": due.map(({ json }) => json) });
  assert.equal(after[0].json.action, "update");
  assert.ok(Date.parse(after[0].json.next_at) > Date.now());
});
