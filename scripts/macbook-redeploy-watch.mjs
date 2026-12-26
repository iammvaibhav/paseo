#!/usr/bin/env node
// Deliver to the MacBook what a deploy could not, once it is back online.
//
// The MacBook is a laptop behind NAT: while it sleeps, nothing this host sends
// can bring its tunnel up. A deploy skips it then, or loses it halfway, and
// writes the commit it still owes to ~/.paseo/macbook-pending-deploy.json
// (scripts/deploy/pending.ts). A systemd timer runs this script every two
// minutes; when something is pending and the MacBook answers, it starts
// `deploy.sh --pending`. Pushing writes nothing there, so a push alone never
// reaches the MacBook.
//
// A deploy quits and relaunches Paseo.app on the user's machine, so this never
// starts one while another runs, and waits a while after one that failed: a
// broken build must not hammer the laptop.
//
// Usage: node scripts/macbook-redeploy-watch.mjs
// Env:   PASEO_MACBOOK_HOST (default "macbook")
//        PASEO_MACBOOK_WATCH_COOLDOWN_MIN (default 30)
//        PASEO_MACBOOK_WATCH_DISABLED=1 to stop acting without removing the timer
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const DEPLOY = path.join(import.meta.dirname, "deploy.sh");
const PASEO_HOME = path.join(homedir(), ".paseo");
const PENDING = path.join(PASEO_HOME, "macbook-pending-deploy.json");
const DEPLOY_LOCK = path.join(PASEO_HOME, "deploy.lock");
const HOST = process.env.PASEO_MACBOOK_HOST || "macbook";
const COOLDOWN_MIN = Number(process.env.PASEO_MACBOOK_WATCH_COOLDOWN_MIN ?? 30);

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function deployRuns() {
  if (!existsSync(DEPLOY_LOCK)) return false;
  try {
    process.kill(Number(readFileSync(DEPLOY_LOCK, "utf8")), 0);
    return true;
  } catch {
    return false;
  }
}

/** Reachable means "ssh completes", not "ping answers": deploy needs ssh. */
async function answers() {
  try {
    await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", HOST, "true"], {
      timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.env.PASEO_MACBOOK_WATCH_DISABLED === "1") return;
  if (!existsSync(PENDING)) return; // nothing owed: the normal case, stay quiet

  const { commit, triedAt } = JSON.parse(readFileSync(PENDING, "utf8"));
  if (triedAt && Date.now() - Date.parse(triedAt) < COOLDOWN_MIN * 60_000) return;
  if (deployRuns() || !(await answers())) return;

  log(`${HOST} is back, delivering ${commit.slice(0, 9)}`);
  try {
    // deploy.sh detaches itself and settles the pending file when it is done.
    const { stdout } = await run("bash", [DEPLOY, "--pending"], { timeout: 120_000 });
    log(stdout.trim().split("\n").slice(0, 2).join(" | "));
  } catch (error) {
    log(`could not start the deploy: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

await main();
