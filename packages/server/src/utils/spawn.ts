import type { ChildProcess, SpawnOptions } from "node:child_process";
import { setProcessSpawnBackend } from "@getpaseo/plugin/internal/process-backend";
import {
  spawnProcess as spawnCli,
  execCommand as execCli,
  type SpawnProcessOptions as CliSpawnOptions,
} from "@getpaseo/plugin/server";
import {
  invalidateExecutableCache,
  isExecutableLaunchFailure,
} from "../executable-resolution/cache.js";
import {
  createProcessLauncher,
  type ProcessLauncher,
  type ProcessLauncherLogger,
} from "../process-launcher/index.js";
import {
  createExternalCommandProcessEnv,
  createPaseoInternalEnv,
  stripAppImageRuntimeEnv,
  stripLinuxDesktopRuntimeEnv,
  type ProcessEnvRecord,
} from "../server/paseo-env.js";

export { stripAppImageRuntimeEnv, stripLinuxDesktopRuntimeEnv };

export interface AcquireDaemonProcessLauncherOptions {
  readonly socketBaseDir?: string;
  readonly logger?: ProcessLauncherLogger;
}

interface ActiveLauncherLease {
  readonly launcher: ProcessLauncher;
  readonly startPromise: Promise<void>;
  refCount: number;
}

let activeLauncherLease: ActiveLauncherLease | null = null;

/**
 * Acquires a ref-counted lease on the daemon's `ProcessLauncher` and binds it as
 * the process spawn backend for `@getpaseo/plugin/server` (no-op in direct mode).
 *
 * When multiple daemons run concurrently in one Node process (such as multi-daemon
 * E2E tests), they share the active launcher instance and the first lease's
 * `socketBaseDir` and `logger` options win until all leases have been released.
 *
 * Returns an idempotent release callback that unbinds and closes the launcher once
 * the final daemon in this process stops.
 */
export async function acquireDaemonProcessLauncher(
  options?: AcquireDaemonProcessLauncherOptions,
): Promise<() => Promise<void>> {
  let lease = activeLauncherLease;
  if (lease === null) {
    const launcher = createProcessLauncher({
      mode: "auto",
      socketBaseDir: options?.socketBaseDir,
      logger: options?.logger,
    });
    if (launcher.mode === "direct") {
      return async () => {};
    }

    const startPromise = (async () => {
      await launcher.start();
      if (activeLauncherLease?.launcher === launcher && launcher.helperPid !== null) {
        setProcessSpawnBackend(launcher);
      }
    })();
    lease = { launcher, startPromise, refCount: 1 };
    activeLauncherLease = lease;
  } else {
    lease.refCount += 1;
  }

  const leasedLauncher = lease.launcher;
  let released = false;
  const release = async (): Promise<void> => {
    if (released) {
      return;
    }
    released = true;
    if (!activeLauncherLease || activeLauncherLease.launcher !== leasedLauncher) {
      return;
    }
    activeLauncherLease.refCount -= 1;
    if (activeLauncherLease.refCount > 0) {
      return;
    }
    activeLauncherLease = null;
    setProcessSpawnBackend(null);
    await leasedLauncher.close();
  };

  try {
    await lease.startPromise;
  } catch (error) {
    await release();
    throw error;
  }

  return release;
}

interface ExternalEnvOptions {
  baseEnv?: ProcessEnvRecord;
  envMode?: "external" | "internal";
  env?: ProcessEnvRecord;
  envOverlay?: ProcessEnvRecord;
}

export type SpawnProcessOptions = Omit<CliSpawnOptions, "env"> & ExternalEnvOptions;

interface ExecCommandOptions extends ExternalEnvOptions {
  cwd?: string;
  encoding?: BufferEncoding;
  killSignal?: NodeJS.Signals;
  timeout?: number;
  maxBuffer?: number;
  shell?: boolean | string;
  signal?: AbortSignal;
  /**
   * Passed through to spawn when set. `execFile` always pipes stdin, which
   * leaves interactive CLIs (e.g. `omp -p`) waiting for an EOF they never get.
   * Callers that pass a prompt as an argument must use
   * `stdio: ["ignore", "pipe", "pipe"]` so the child sees EOF on stdin.
   */
  stdio?: SpawnOptions["stdio"];
}

interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export function waitForSpawnedPid(
  child: Pick<ChildProcess, "pid" | "once" | "off">,
): Promise<number | null> {
  if (typeof child.pid === "number") {
    return Promise.resolve(child.pid);
  }
  return new Promise<number | null>((resolve) => {
    const cleanup = (): void => {
      child.off("spawn", onSettled);
      child.off("error", onSettled);
      child.off("exit", onSettled);
      child.off("close", onSettled);
    };
    const onSettled = (): void => {
      cleanup();
      resolve(typeof child.pid === "number" ? child.pid : null);
    };
    child.once("spawn", onSettled);
    child.once("error", onSettled);
    child.once("exit", onSettled);
    child.once("close", onSettled);
  });
}

export function spawnProcess(
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): ChildProcess {
  const { baseEnv, env, envOverlay, ...spawnOptions } = options ?? {};
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  const childEnv =
    options?.envMode === "internal"
      ? createPaseoInternalEnv({ ...resolvedBaseEnv, ...envOverlay })
      : createExternalCommandProcessEnv(
          command,
          resolvedBaseEnv,
          ...(envOverlay ? [envOverlay] : []),
        );

  const child = spawnCli(command, args, {
    ...spawnOptions,
    env: childEnv,
    signal: options?.signal,
  });
  child.once("error", (error) => {
    if (isExecutableLaunchFailure(error)) {
      invalidateExecutableCache(command);
    }
  });
  return child;
}

export async function execCommand(
  command: string,
  args: string[],
  options?: ExecCommandOptions,
): Promise<ExecCommandResult> {
  const { baseEnv, env, envOverlay } = options ?? {};
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  const childEnv =
    options?.envMode === "internal"
      ? createPaseoInternalEnv({ ...resolvedBaseEnv, ...envOverlay })
      : createExternalCommandProcessEnv(
          command,
          resolvedBaseEnv,
          ...(envOverlay ? [envOverlay] : []),
        );

  try {
    if (options?.stdio) {
      return await execCommandCollectOutput(command, args, options, childEnv);
    }
    return (await execCli(command, args, {
      cwd: options?.cwd,
      env: childEnv,
      shell: options?.shell,
      encoding: options?.encoding ?? "utf8",
      signal: options?.signal,
      killSignal: options?.killSignal,
      timeout: options?.timeout,
      maxBuffer: options?.maxBuffer,
    })) as ExecCommandResult;
  } catch (error) {
    if (isExecutableLaunchFailure(error)) {
      invalidateExecutableCache(command);
    }
    throw error;
  }
}

/**
 * `execFile`-style collection over a raw spawn with caller-controlled stdio.
 * Needed whenever the child must NOT inherit a piped stdin that stays open
 * (execFile always pipes, so `omp -p` blocks on an EOF that never arrives).
 * Replicates execFile semantics: timeout kills with killSignal, maxBuffer
 * overflow kills, non-zero exit rejects with stdout/stderr attached.
 */
function execCommandCollectOutput(
  command: string,
  args: string[],
  options: ExecCommandOptions,
  childEnv: NodeJS.ProcessEnv,
): Promise<ExecCommandResult> {
  const encoding = options.encoding ?? "utf8";
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const timeoutMs = options.timeout;
  const killSignal = options.killSignal ?? "SIGTERM";
  const commandLabel = [command, ...args].join(" ");
  const { promise, resolve, reject } = Promise.withResolvers<ExecCommandResult>();

  const child = spawnCli(command, args, {
    cwd: options.cwd,
    env: childEnv,
    shell: options.shell,
    signal: options.signal,
    stdio: options.stdio,
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let exceeded = false;
  let timedOut = false;
  let settled = false;
  // The DOM + @types/node global `setTimeout` declarations disagree on the
  // handle type; `number` is accepted by both `clearTimeout` signatures.
  let timer: number | undefined;

  const fail = (
    message: string,
    extra: { code?: number | string | null; signal?: NodeJS.Signals | null; killed?: boolean },
  ): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    timer = undefined;
    const error = Object.assign(new Error(message), {
      stdout: Buffer.concat(stdoutChunks).toString(encoding),
      stderr: Buffer.concat(stderrChunks).toString(encoding),
      cmd: commandLabel,
    }) as Error & {
      stdout: string;
      stderr: string;
      cmd: string;
      code?: number | string | null;
      signal?: NodeJS.Signals | null;
      killed?: boolean;
    };
    if (extra.code !== undefined) {
      error.code = extra.code;
    }
    if (extra.signal !== undefined) {
      error.signal = extra.signal;
    }
    if (extra.killed !== undefined) {
      error.killed = extra.killed;
    }
    reject(error);
  };

  const resolveOutput = (): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    timer = undefined;
    resolve({
      stdout: Buffer.concat(stdoutChunks).toString(encoding),
      stderr: Buffer.concat(stderrChunks).toString(encoding),
    });
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxBuffer) {
      exceeded = true;
      child.kill(killSignal);
      return;
    }
    stdoutChunks.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > maxBuffer) {
      exceeded = true;
      child.kill(killSignal);
      return;
    }
    stderrChunks.push(chunk);
  });

  child.on("error", (error: NodeJS.ErrnoException) => {
    fail(`Failed to spawn ${commandLabel}: ${error.message}`, {
      code: error.code ?? null,
    });
  });
  child.on("close", (code, signal) => {
    if (exceeded) {
      fail(`stdout maxBuffer length exceeded: ${commandLabel}`, {
        code,
        signal,
        killed: true,
      });
      return;
    }
    if (timedOut) {
      fail(`Command failed: ${commandLabel} (timed out after ${timeoutMs}ms)`, {
        code,
        signal,
        killed: true,
      });
      return;
    }
    if (code === 0) {
      resolveOutput();
      return;
    }
    fail(`Command failed: ${commandLabel}`, { code, signal });
  });

  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill(killSignal);
    }, timeoutMs) as unknown as number;
  }

  return promise;
}
