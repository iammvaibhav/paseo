import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import { EventLoopFreezeLog } from "./event-loop-freeze-log.js";

interface FreezeLine {
  msg: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  wholeProcess: boolean;
  running: { atMs: number; stack: string[] }[];
}

let lines: FreezeLine[];
let log: EventLoopFreezeLog;

beforeEach(async () => {
  lines = [];
  log = new EventLoopFreezeLog(
    pino({ base: null }, { write: (line: string) => void lines.push(JSON.parse(line)) }),
  );
  // The sampling thread has to be up before the event loop stops.
  await delay(500);
});

afterEach(() => log.stop());

function rebuildEverything(forMs: number): void {
  const end = Date.now() + forMs;
  while (Date.now() < end);
}

test("a freeze is logged with its time, its length and the function that caused it", async () => {
  const before = Date.now();
  rebuildEverything(900);
  const after = Date.now();
  await delay(500);

  expect(lines).toHaveLength(1);
  const [freeze] = lines;
  expect(freeze!.msg).toBe("event_loop.freeze");
  expect(freeze!.durationMs).toBeGreaterThan(700);
  expect(Date.parse(freeze!.startedAt)).toBeGreaterThan(before - 250);
  expect(Date.parse(freeze!.endedAt)).toBeGreaterThanOrEqual(after);
  expect(freeze!.wholeProcess).toBe(false);
  expect(freeze!.running[0]!.stack[0]).toContain("rebuildEverything");
});

test("waiting and short work are not freezes", async () => {
  await delay(700);
  rebuildEverything(200);
  await delay(400);
  expect(lines).toEqual([]);
});
