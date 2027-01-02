// The fleet page owns collection and only embeds omp after the recount.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { spawnProcess } from "@getpaseo/server/process";
import { shell } from "electron";
import log from "electron-log/main";

const DEFAULT_PORT = 3848;
const SERVE_TIMEOUT_MS = 30_000;
const READY_POLL_INTERVAL_MS = 100;
const PROBE_TIMEOUT_MS = 750;
const STDERR_TAIL_LIMIT = 4_000;
const SIGKILL_GRACE_MS = 500;

export interface OpenOmpStatsFleetResult {
  url: string;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** `OMP_FLEET_PORT` is the script's own knob; honour it so both agree on a port. */
function resolvePort(): number {
  const raw = Number.parseInt(process.env.OMP_FLEET_PORT ?? "", 10);
  return Number.isInteger(raw) && raw > 0 && raw < 65_536 ? raw : DEFAULT_PORT;
}

/**
 * The script ships as an extraResource so a packaged app can run it. In a dev
 * checkout `__dirname` is `<repo>/packages/desktop/dist/features` — the same
 * `__dirname` anchor `getAppDistDir()` uses in main.ts.
 */
function resolveScriptPath(): string | null {
  const candidates = [
    process.env.PASEO_OMP_FLEET_SCRIPT,
    path.join(process.resourcesPath, "scripts", "omp-stats-fleet.sh"),
    path.resolve(__dirname, "../../../..", "scripts", "omp-stats-fleet.sh"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function dashboardReady(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: "error",
    });
    return response.ok && (await response.text()) === "paseo-fleet-stats";
  } catch {
    return false;
  }
}

// The script wraps its diagnostics in SGR colour codes (`log()` dims, `die()` reds).
// oxlint-disable-next-line no-control-regex
const ANSI_SGR_PATTERN = /\u001B\[[0-9;]*m/g;

/** The script's own diagnostics are `[fleet] …` lines; the last one is the cause. */
function lastDiagnosticLine(stderr: string): string {
  const lines = stderr
    .replace(ANSI_SGR_PATTERN, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "";
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  // The script fans out to ssh children and the omp server, so signalling the
  // group is what actually stops them.
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The group is already gone, or we never became its leader.
    }
  }
  child.kill(signal);
}

function killChild(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  killProcessGroup(child, "SIGTERM");
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      killProcessGroup(child, "SIGKILL");
    }
  }, SIGKILL_GRACE_MS).unref();
}

interface ScriptRun {
  child: ChildProcess;
  readStderrTail: () => string;
}

function runScript(scriptPath: string, args: string[], port: number): ScriptRun {
  log.info("[omp-fleet] running", { scriptPath, args, port });
  // `bash <script>` rather than executing it: extraResources does not
  // guarantee the exec bit survives packaging.
  const child = spawnProcess("bash", [scriptPath, ...args], {
    detached: true,
    envOverlay: { OMP_FLEET_PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderrTail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-STDERR_TAIL_LIMIT);
  });
  return { child, readStderrTail: () => lastDiagnosticLine(stderrTail) };
}

async function waitForDashboard(port: number, run: ScriptRun): Promise<void> {
  const deadline = Date.now() + SERVE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error(run.readStderrTail() || "Fleet stats dashboard exited before serving");
    }
    if (await dashboardReady(port)) {
      return;
    }
    await sleep(READY_POLL_INTERVAL_MS);
  }
  throw new Error("Timed out starting the fleet stats dashboard");
}

class OmpStatsFleetManager {
  private server: ChildProcess | null = null;
  private pending: Promise<OpenOmpStatsFleetResult> | null = null;

  open(): Promise<OpenOmpStatsFleetResult> {
    this.pending ??= this.start().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  stop(): void {
    killChild(this.server);
    this.server = null;
  }

  private async start(): Promise<OpenOmpStatsFleetResult> {
    const port = resolvePort();
    const url = `http://127.0.0.1:${port}`;
    const scriptPath = resolveScriptPath();
    if (!scriptPath) {
      throw new Error("omp-stats-fleet.sh is missing from this Paseo install");
    }

    if (!(await dashboardReady(port))) {
      if (this.server) throw new Error("Fleet stats is not responding. Try again shortly.");
      await this.serve(scriptPath, port);
    }
    await shell.openExternal(url);
    return { url };
  }

  private async serve(scriptPath: string, port: number): Promise<void> {
    const run = runScript(scriptPath, ["--desktop"], port);
    this.server = run.child;
    run.child.once("exit", (code, signal) => {
      log.info("[omp-fleet] dashboard exited", { code, signal });
      if (this.server === run.child) {
        this.server = null;
      }
    });
    try {
      await waitForDashboard(port, run);
    } catch (error) {
      killChild(run.child);
      this.server = null;
      throw error;
    }
  }
}

let manager: OmpStatsFleetManager | null = null;

/** Opens the fleet stats dashboard in the browser, refreshing the data behind it. */
export function openOmpStatsFleet(): Promise<OpenOmpStatsFleetResult> {
  manager ??= new OmpStatsFleetManager();
  return manager.open();
}

export function stopOmpStatsFleet(): void {
  manager?.stop();
}
