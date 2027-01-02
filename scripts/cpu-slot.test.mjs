import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cpuSlot = fileURLToPath(new URL("./cpu-slot.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "cpu-slot-"));
const slot = `test-${process.pid}`;
after(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(`/tmp/paseo-cpu-slot-${slot}.lock`, { force: true });
});

const skip = hasFlock() && process.execve ? false : "needs flock and process.execve";

function hasFlock() {
  try {
    execFileSync("flock", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Starts a command that becomes another program the way tsgo's launcher does, and logs its start and end. */
function start(log, seconds) {
  const script = `echo start >> ${log}; sleep ${seconds}; echo end >> ${log}`;
  const launcher = `process.execve("/bin/sh", ["sh", "-c", ${JSON.stringify(script)}], process.env)`;
  const child = spawn("sh", [cpuSlot, slot, process.execPath, "-e", launcher], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.message = "";
  child.stderr.setEncoding("utf8").on("data", (text) => (child.message += text));
  child.exited = once(child, "exit");
  return child;
}

async function started(log) {
  for (let i = 0; i < 100; i += 1) {
    if (readLog(log).includes("start")) return;
    await sleep(50);
  }
  assert.fail("the command never started");
}

function readLog(log) {
  try {
    return readFileSync(log, "utf8").trim().split("\n");
  } catch {
    return [];
  }
}

test("a second run waits until the first command is done", { skip }, async () => {
  const log = join(dir, "two-runs");
  const first = start(log, 1);
  await started(log);
  const second = start(log, 0);
  await Promise.all([first.exited, second.exited]);
  assert.deepEqual(readLog(log), ["start", "end", "start", "end"]);
  assert.match(second.message, /waiting for the 'test-\d+' slot/);
});

test("stopping the run stops the command", { skip }, async () => {
  const log = join(dir, "stopped");
  const run = start(log, 1);
  await started(log);
  run.kill("SIGTERM");
  await run.exited;
  await sleep(1500);
  assert.deepEqual(readLog(log), ["start"]);
});

test("without flock the command runs unqueued", () => {
  const bin = mkdtempSync(join(dir, "bin-"));
  symlinkSync("/bin/sh", join(bin, "sh"));
  const output = execFileSync("/bin/sh", [cpuSlot, slot, "sh", "-c", "echo ran"], {
    env: { PATH: bin },
    encoding: "utf8",
  });
  assert.equal(output, "ran\n");
});
