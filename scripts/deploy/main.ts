// Paseo fleet deploy. Entry point: ./scripts/deploy.sh (see usage below).
//
// Hosts come from the inventory (inventory.ts). Each run ships only what
// changed since a host's last deploy (plan.ts): a UI-only commit rebuilds the
// desktop app and Vercel and restarts no daemon. Host-side work runs from
// scripts in scripts/deploy/host/, piped over ssh (shell.ts).
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { Host, Service } from "./inventory.ts";
import { SwitchGate } from "./gate.ts";
import { daemonHostnames, loadInventory, passwordVar, peersFor, selfHost } from "./inventory.ts";
import type { Outcome, Pending } from "./pending.ts";
import { outcomeFor, pendingAfter, readPending, writePending } from "./pending.ts";
import type { WantedOmp } from "./omp.ts";
import {
  OMP_MIN_AGE_DAYS,
  describeAge,
  describeOmpChange,
  fetchReleases,
  isOmpVersion,
  newestAgedRelease,
} from "./omp.ts";
import type { Component, DeployMode, HostPlan, HostState } from "./plan.ts";
import { COMPONENT_PATHS, describePlan, makePlan } from "./plan.ts";
import type { Job } from "./shell.ts";
import { Log, hostCommand, runJobs, runLocal, runScript } from "./shell.ts";

const USAGE = `Usage: ./scripts/deploy.sh [desktop|ios] [options]

  (no argument)     deploy what changed since each host's last deploy, to every host
  desktop           only build + install the MacBook app
  ios               only build the iOS app on the MacBook and publish it to ios.thevm.space

Options:
  --hosts a,b       only these inventory hosts
  --force           redeploy unchanged parts too
  --no-ios          leave out the iPhone app; the next run without this builds it
  --now             switch as soon as every host is ready, without the two-minute notice
  --omp-version x   install exactly this omp release everywhere, also a younger or older one
                    (default: the newest that is at least ${OMP_MIN_AGE_DAYS} days old, never a downgrade)
  --pending         only bring the MacBook what an earlier run could not, if anything
  --dry-run         print the plan; change nothing (no commit, no push)
  --commit "msg"    commit the dirty tree with this subject first
  --merge-upstream  also merge upstream/main before pushing
  --foreground      stay attached (default: detach; follow ~/.paseo/deploy-logs/latest.log)

Inventory: ~/.paseo/fleet-hosts.json   Secrets: ~/.paseo/deploy.env (chmod 600)`;

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const BRANCH = "vaibhav/customizations";
const PASEO_HOME = path.join(homedir(), ".paseo");
const LOG_ROOT = path.join(PASEO_HOME, "deploy-logs");
const LOCK_FILE = path.join(PASEO_HOME, "deploy.lock");
const DEPLOY_ENV = path.join(PASEO_HOME, "deploy.env");
const VERCEL_STATE = path.join(PASEO_HOME, "deploy-vercel");
/** What the MacBook is still owed; no file means nothing. */
const PENDING_FILE = path.join(PASEO_HOME, "macbook-pending-deploy.json");
/** Builders' checkouts, relative to the remote $HOME. */
const REMOTE_REPO = "$HOME/paseo";

interface Options {
  mode: DeployMode;
  hosts: string[];
  force: boolean;
  skipIos: boolean;
  now: boolean;
  ompVersion: string;
  pending: boolean;
  dryRun: boolean;
  commit: string;
  mergeUpstream: boolean;
  foreground: boolean;
  child: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    mode: "all",
    hosts: [],
    force: false,
    skipIos: false,
    now: false,
    ompVersion: "",
    pending: false,
    dryRun: false,
    commit: "",
    mergeUpstream: false,
    foreground: false,
    child: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => argv[++i] ?? die(`${arg} needs a value`);
    if (arg === "desktop" || arg === "ios") options.mode = arg;
    else if (arg === "--hosts") options.hosts = value().split(",").filter(Boolean);
    else if (arg === "--force") options.force = true;
    else if (arg === "--no-ios") options.skipIos = true;
    else if (arg === "--now") options.now = true;
    else if (arg === "--omp-version") options.ompVersion = value().replace(/^v/, "");
    else if (arg === "--pending") options.pending = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--commit") options.commit = value();
    else if (arg === "--merge-upstream") options.mergeUpstream = true;
    else if (arg === "--foreground") options.foreground = true;
    else if (arg === "--child") options.child = value();
    else if (arg === "-h" || arg === "--help" || arg === "help") {
      console.log(USAGE);
      process.exit(0);
    } else die(`unknown argument "${arg}"\n\n${USAGE}`);
  }
  if (options.ompVersion) checkOmpVersion(options);
  return options;
}

function checkOmpVersion({ ompVersion, mode, pending }: Options): void {
  if (!isOmpVersion(ompVersion)) die("--omp-version needs a release, such as 19.8.14");
  if (mode !== "all" || pending) die("--omp-version needs a full deploy");
}

function die(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function git(...args: string[]): string {
  return execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" }).trim();
}

/**
 * KEY=value lines from ~/.paseo/deploy.env (the existing environment wins),
 * and ~/.local/bin on PATH: omp, gh and cloudflared live there, and shells
 * spawned by agents, timers and flotilla often lack it.
 *
 * Deploy always manages each host's ~/.paseo daemon, so variables that pick
 * another Paseo instance are dropped first. Agent shells in a worktree often
 * export PASEO_HOME=<worktree>/.dev/paseo-home; this host's scripts run
 * locally with this environment, and activate-runtime.sh would write that
 * home into paseo-daemon.service, leaving ~/.paseo with no daemon.
 */
function loadDeployEnv(): void {
  for (const key of ["PASEO_HOME", "PASEO_HOST", "PASEO_LISTEN"]) delete process.env[key];
  const localBin = path.join(homedir(), ".local", "bin");
  if (!(process.env.PATH ?? "").split(path.delimiter).includes(localBin)) {
    process.env.PATH = `${process.env.PATH ?? ""}${path.delimiter}${localBin}`;
  }
  if (!existsSync(DEPLOY_ENV)) return;
  for (const line of readFileSync(DEPLOY_ENV, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
}

/**
 * Re-run in a new session so cancelling the agent tool that started deploy
 * cannot kill it halfway. The parent prints where the log is and exits.
 */
function detach(argv: string[]): never {
  const runDir = path.join(LOG_ROOT, `run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(runDir, { recursive: true });
  const out = openSync(path.join(runDir, "deploy.log"), "a");
  const child = spawn(process.execPath, [process.argv[1], ...argv, "--child", runDir], {
    detached: true,
    stdio: ["ignore", out, out],
    cwd: ROOT,
  });
  child.unref();
  console.log(`Detached deploy started pid=${child.pid}`);
  console.log(`  run dir: ${runDir}`);
  console.log(`  follow:  tail -f ${path.join(LOG_ROOT, "latest.log")}`);
  process.exit(0);
}

function takeLock(): void {
  if (existsSync(LOCK_FILE)) {
    const pid = Number(readFileSync(LOCK_FILE, "utf8"));
    try {
      process.kill(pid, 0);
      die(`another deploy is running (pid ${pid}); its log: ${path.join(LOG_ROOT, "latest.log")}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  writeFileSync(LOCK_FILE, String(process.pid));
  process.on("exit", () => rmSync(LOCK_FILE, { force: true }));
}

function linkLatest(runDir: string): void {
  for (const [link, target] of [
    [path.join(LOG_ROOT, "latest-run"), runDir],
    [path.join(LOG_ROOT, "latest.log"), path.join(runDir, "deploy.log")],
  ]) {
    rmSync(link, { force: true });
    symlinkSync(target, link);
  }
  writeFileSync(path.join(runDir, "pid"), String(process.pid));
}

/** Commit (only with --commit), fast-forward to origin, optionally merge upstream, push. */
function syncGit(options: Options, log: Log): void {
  if (git("rev-parse", "--abbrev-ref", "HEAD") !== BRANCH)
    die(`deploy runs from ${BRANCH}; ${ROOT} is not on it`);
  if (existsSync(path.join(ROOT, ".git", "MERGE_HEAD")))
    die(`a merge is in progress in ${ROOT}; finish it first`);
  if (git("status", "--porcelain") !== "") {
    if (!options.commit)
      die(`uncommitted changes in ${ROOT}: commit them, or pass --commit "<subject>"`);
    log.line(`committing: ${options.commit}`);
    git("add", "-A");
    execFileSync("git", ["-C", ROOT, "commit", "-m", options.commit], { stdio: "inherit" });
  }
  git("fetch", "-q", "origin", "--prune");
  if (git("rev-list", "--count", `HEAD..origin/${BRANCH}`) !== "0") {
    try {
      git("merge", "-q", "--ff-only", `origin/${BRANCH}`);
    } catch {
      die(`${BRANCH} diverged from origin/${BRANCH}; merge it, then redeploy`);
    }
  }
  if (options.mergeUpstream) {
    git("fetch", "-q", "upstream", "--prune");
    try {
      execFileSync("git", ["-C", ROOT, "merge", "--no-edit", "upstream/main"], {
        stdio: "inherit",
      });
    } catch {
      die(
        "merging upstream/main hit conflicts; the merge is left in progress: resolve, commit, redeploy",
      );
    }
  }
  log.line(`pushing ${BRANCH} to origin`);
  execFileSync("git", ["-C", ROOT, "push", "-q", "origin", BRANCH], { stdio: "inherit" });
}

/** True when `commit` is `ancestor` or a later one. */
function contains(commit: string, ancestor: string): boolean {
  try {
    execFileSync("git", ["-C", ROOT, "merge-base", "--is-ancestor", ancestor, commit], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false; // an older or another line, or a commit this checkout does not know
  }
}

/** True when a file of `component` changed between `since` and the commit this run ships. */
function changedSince(component: Component, since: string | undefined, head: string): boolean {
  if (!since) return true;
  try {
    execFileSync("git", [
      "-C",
      ROOT,
      "diff",
      "--quiet",
      since,
      head,
      "--",
      ...COMPONENT_PATHS[component],
    ]);
    return false;
  } catch {
    return true; // differences, or a commit this checkout does not know
  }
}

/** Raises GitHub's API rate limit; optional. */
function githubToken(): string | undefined {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** The omp release this run installs; null leaves every host's omp as it is. */
async function wantedOmp(explicit: string, log: Log): Promise<WantedOmp | null> {
  try {
    const now = Date.now();
    const releases = await fetchReleases(githubToken());
    if (explicit) {
      const release = releases.find(({ version }) => version === explicit);
      if (!release) die(`--omp-version: ${explicit} is not one of the latest stable omp releases`);
      log.line(`omp: ${explicit} was asked for (${describeAge(release.publishedAt, now)})`);
      return { ...release, exact: true };
    }
    const wanted = newestAgedRelease(releases, now);
    log.line(
      wanted
        ? `omp: the newest release at least ${OMP_MIN_AGE_DAYS} days old is ${wanted.version} (${describeAge(wanted.publishedAt, now)})`
        : `omp: no release is ${OMP_MIN_AGE_DAYS} days old yet; leaving omp as it is`,
    );
    return wanted;
  } catch (error) {
    const reason = `the release dates could not be read (${(error as Error).message})`;
    if (explicit) {
      log.line(`omp: ${reason}; installing ${explicit} because it was asked for`);
      return { version: explicit, exact: true };
    }
    log.line(`omp: ${reason}; leaving omp as it is on every host`);
    return null;
  }
}

/** Generate daemon passwords for new targets; every host needs one for peers. */
function ensurePasswords(hosts: Host[], log: Log): void {
  for (const host of hosts) {
    const key = passwordVar(host.name);
    if (process.env[key]) continue;
    if (host.role !== "target")
      die(`${key} is not set: add ${host.name}'s daemon password to ${DEPLOY_ENV}`);
    const password = randomBytes(18).toString("base64url");
    appendFileSync(DEPLOY_ENV, `${key}=${password}\n`, { mode: 0o600 });
    process.env[key] = password;
    log.line(`generated a daemon password for ${host.name} (${key} in ${DEPLOY_ENV})`);
  }
}

async function readStates(hosts: Host[], self: string, log: Log) {
  const states: Record<string, HostState> = {};
  const ompVersions: Record<string, string> = {};
  const reachable: string[] = [];
  await Promise.all(
    hosts.map(async (host) => {
      try {
        const out = await runScript(
          host,
          self,
          `echo "::omp::$(omp --version 2>/dev/null || true)"
cat "$HOME/.paseo/deploy-state.json" 2>/dev/null || echo "{}"`,
          {
            log: new Log(path.join(log.file, "..", `state-${host.name}.log`), false),
          },
        );
        states[host.name] = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as HostState;
        const omp = /::omp::omp\/(\d+\.\d+\.\d+\S*)/.exec(out)?.[1];
        if (omp) ompVersions[host.name] = omp;
        reachable.push(host.name);
      } catch {
        // unreachable: reported by the plan
      }
    }),
  );
  return { states, ompVersions, reachable };
}

interface Run {
  self: Host;
  hosts: Host[];
  head: string;
  states: Record<string, HostState>;
  tarballs: Map<string, string>;
  runDir: string;
  /** The kit tarball, built once per run on first use. */
  kit?: Promise<string>;
}

async function stamp(run: Run, host: Host, log: Log, values: HostState): Promise<void> {
  const state = { ...run.states[host.name], ...values };
  run.states[host.name] = state;
  await runScript(
    host,
    run.self.name,
    'mkdir -p "$HOME/.paseo" && cat > "$HOME/.paseo/deploy-state.json"',
    {
      log,
      input: JSON.stringify(state),
    },
  );
}

/** From the commit being shipped, which is older than this checkout when it was pending. */
function hostScript(run: Run, name: string): string {
  return git("show", `${run.head}:scripts/deploy/host/${name}`);
}

function repoDir(run: Run, host: Host): string {
  return host.name === run.self.name ? `'${ROOT}'` : REMOTE_REPO;
}

/** Where the kit lives on every host; kit services run from here. */
const KIT_DIR = "$HOME/.local/share/paseo/kit";
/** Repo files the kit services need. Hosts without a checkout run them from the kit. */
const KIT_PATHS = [
  "scripts/code-server",
  "scripts/stall-check.mjs",
  "scripts/install-stall-cron.sh",
  "scripts/set-omp-verifier-role.mjs",
  "packages/server/resources/verifier-agent.md",
  "plugins",
];
const KIT_SERVICES = new Set<Service>(["omp", "code-server", "stall-cron"]);
/** node on any host: the packaged runtime's, else nvm's. */
const HOST_NODE =
  'NODE="$HOME/.local/share/paseo/current/bin/node"; [ -x "$NODE" ] || NODE="$(command -v node)"';

/** The commit's kit files plus a paseo-bridge .vsix (packaged here: targets have no npx). */
function buildKit(run: Run, log: Log): Promise<string> {
  run.kit ??= (async () => {
    const stage = path.join(run.runDir, "kit");
    const tarball = path.join(run.runDir, "kit.tar.gz");
    const bridge = path.join(stage, "scripts/code-server/paseo-bridge");
    log.line("building the service kit");
    await runLocal(
      `rm -rf '${stage}' && mkdir -p '${stage}'
git -C '${ROOT}' archive ${run.head} ${KIT_PATHS.join(" ")} | tar -x -C '${stage}'
sed -i.bak 's/"version": *"[^"]*"/"version": "0.1.'"$(date +%s)"'"/' '${bridge}/package.json' && rm '${bridge}/package.json.bak'
(cd '${bridge}' && pnpm dlx @vscode/vsce package --skip-license --no-dependencies --allow-missing-repository --out ../paseo-bridge.vsix >/dev/null)
tar -czf '${tarball}' -C '${stage}' . && rm -rf '${stage}'`,
      log,
    );
    return tarball;
  })();
  return run.kit;
}

/** Replace the host's kit with this run's. */
async function shipKit(run: Run, host: Host, log: Log): Promise<void> {
  const kit = await buildKit(run, log);
  log.line("installing the service kit");
  await runLocal(
    `cat '${kit}' | ${hostCommand(
      host,
      run.self.name,
      `set -e; k="${KIT_DIR}"; rm -rf "$k.new"; mkdir -p "$k.new"; tar -xz -C "$k.new"; rm -rf "$k"; mv "$k.new" "$k"`,
    )}`,
    log,
  );
}

/** The planned omp release, in-repo plugins, verifier agent role. */
async function ompStep(run: Run, host: Host, plan: HostPlan, log: Log): Promise<void> {
  log.line("omp: release, plugins, verifier role");
  const strict = host.daemon === "systemd";
  await runScript(
    host,
    run.self.name,
    `${hostScript(run, "install-omp.sh")}
command -v omp >/dev/null || { echo "omp not installed"; exit 0; }
omp_version() { omp --version | sed 's/^omp\\///' | tr -d '[:space:]'; }
if [[ -n "$OMP_TARGET" && "$(omp_version)" != "$OMP_TARGET" ]]; then
  install_omp "$OMP_TARGET" || echo "warning: installing omp $OMP_TARGET failed"
  v="$(omp_version)"
  if [[ "$v" != "$OMP_TARGET" ]]; then
    echo "omp is $v, not $OMP_TARGET" >&2
    [[ "$STRICT" == 1 ]] && exit 1
  fi
fi
bash plugins/install.sh "$HOST_NAME" || echo "warning: omp plugin install failed"
${HOST_NODE}
"$NODE" scripts/set-omp-verifier-role.mjs "$(base64 < packages/server/resources/verifier-agent.md | tr -d '\\n')"`,
    {
      log,
      cwd: KIT_DIR,
      env: {
        OMP_TARGET: plan.omp?.to ?? "",
        STRICT: strict ? "1" : "0",
        HOST_NAME: host.name,
      },
    },
  );
}

const SERVICE_SCRIPTS: Partial<Record<Service, string>> = {
  "code-server": 'bash scripts/code-server/install.sh "$BIND"',
  "stall-cron": `${HOST_NODE}; bash scripts/install-stall-cron.sh "$PWD" "$HOME/.paseo" "$NODE"`,
  "macbook-watch": 'bash scripts/install-macbook-redeploy-watch.sh "$PWD" "$HOME/.paseo"',
};

/** Run a service's installer from the kit (or the checkout, for the watch). */
async function serviceStep(run: Run, host: Host, service: Service, log: Log): Promise<void> {
  const script = SERVICE_SCRIPTS[service];
  if (!script) return;
  log.line(`service: ${service}`);
  await runScript(host, run.self.name, script, {
    log,
    cwd: KIT_SERVICES.has(service) ? KIT_DIR : repoDir(run, host),
    env: {
      // The desktop machine opens VS Code Web locally; every other host is
      // reached over NetBird only.
      BIND: `${host.daemon === "desktop" ? "127.0.0.1" : host.address}:${host.codeServerPort}`,
      PASEO_PASSWORD: process.env[passwordVar(host.name)] ?? "",
      GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? "",
    },
  });
}

/**
 * Before a host's daemon (re)starts: the kit, then omp + plugins, so resurrected
 * agents load plugins that match the new omp natives.
 */
async function prepareHost(run: Run, host: Host, plan: HostPlan, log: Log): Promise<void> {
  const usesKit = host.services.some((service) => KIT_SERVICES.has(service));
  if (!usesKit || (!plan.routine && plan.services.length === 0)) return;
  await shipKit(run, host, log);
  if (plan.routine && host.services.includes("omp")) await ompStep(run, host, plan, log);
}

/** After the daemon: changed services, then the idempotent per-run ones. */
async function hostServices(run: Run, host: Host, plan: HostPlan, log: Log): Promise<void> {
  for (const service of plan.services) {
    if (service === "omp-proxy") continue;
    await serviceStep(run, host, service, log);
    await stamp(run, host, log, { [service]: run.head } as HostState);
  }
  if (!plan.routine) return;
  if (host.services.includes("code-server")) await codeServerSettingsStep(run, host, log);
  for (const service of ["stall-cron", "macbook-watch"] as const) {
    if (host.services.includes(service)) await serviceStep(run, host, service, log);
  }
}

/**
 * This host's live code-server settings → another Linux code-server host,
 * merged so the remote's own keys survive. Writes only when the result differs.
 * No restart: VS Code watches settings.json and applies it live, while a
 * restart drops every open window's session.
 */
async function codeServerSettingsStep(run: Run, host: Host, log: Log): Promise<void> {
  const source = path.join(homedir(), ".local/share/code-server/User/settings.json");
  if (host.name === run.self.name || host.daemon !== "systemd" || !existsSync(source)) return;
  const file = "$HOME/.local/share/code-server/User/settings.json";
  const current = await runScript(host, run.self.name, `cat "${file}" 2>/dev/null || echo "{}"`, {
    log,
  });
  type Json = Record<string, unknown>;
  const isObject = (value: unknown): value is Json =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  // jq's `remote * local`: objects merge recursively, this host's values win.
  const merge = (base: unknown, over: unknown): unknown => {
    if (!isObject(base) || !isObject(over)) return over;
    const out: Json = { ...base };
    for (const [key, value] of Object.entries(over)) out[key] = merge(base[key], value);
    return out;
  };
  let remote: unknown = {};
  try {
    remote = JSON.parse(current);
  } catch {
    // unparseable remote settings: this host's file wins outright
  }
  const next = `${JSON.stringify(merge(remote, JSON.parse(readFileSync(source, "utf8"))), null, 2)}\n`;
  if (JSON.stringify(JSON.parse(next)) === JSON.stringify(remote)) return;
  log.line("code-server settings changed; pushing");
  await runScript(host, run.self.name, `mkdir -p "$(dirname "${file}")" && cat > "${file}"`, {
    log,
    input: next,
  });
}

/** Build the server + web UI in the checkout and package the runtime. */
async function buildStep(run: Run, host: Host, log: Log): Promise<void> {
  log.line("build server + web UI, package runtime");
  const out = await runScript(
    host,
    run.self.name,
    `pnpm run build:server
pnpm run build:daemon-web-ui
dir="$ARTIFACT_DIR"; dir="\${dir/#\\~/$HOME}"; mkdir -p "$dir"
echo "::tarball::$(PASEO_REPO_DIR="$PWD" PASEO_ARTIFACT_DIR="$dir" node --input-type=module -)"`,
    {
      log,
      cwd: repoDir(run, host),
      env: { ARTIFACT_DIR: host.artifactDir },
      input: hostScript(run, "package-runtime.mjs"),
    },
  );
  const tarball = /::tarball::(\S+)/.exec(out)?.[1];
  if (!tarball) throw new Error("packaging printed no tarball path");
  run.tarballs.set(host.name, tarball);
}

async function activate(
  run: Run,
  host: Host,
  mode: "unpack" | "install" | "activate",
  tarball: string,
  log: Log,
) {
  await runScript(host, run.self.name, hostScript(run, "activate-runtime.sh"), {
    log,
    args: [mode, tarball],
    env: {
      PASEO_KEEP_ARTIFACT: host.role === "builder" ? "1" : "0",
    },
  });
}

function configPayload(run: Run, host: Host): Record<string, unknown> {
  return {
    peers: peersFor(run.hosts, host.name, process.env),
    hostnames: daemonHostnames(host),
    webUi: true,
    // Targets stay minimal: no local speech models unless voice is turned on
    // there explicitly. Builders keep whatever the daemon defaults to.
    ...(host.role === "target" ? { localSpeechDefault: false } : {}),
  };
}

async function writeConfig(
  run: Run,
  host: Host,
  payload: Record<string, unknown>,
  log: Log,
): Promise<void> {
  await runScript(
    host,
    run.self.name,
    'n="$HOME/.local/share/paseo/current/bin/node"; [ -x "$n" ] || n=node; "$n" -',
    {
      log,
      env: { PASEO_HOST_CONFIG: JSON.stringify(payload) },
      input: hostScript(run, "host-config.cjs"),
    },
  );
}

/** Ship a builder's tarball to a target through this host, checksum-verified. */
async function ship(run: Run, builder: Host, target: Host, log: Log): Promise<string> {
  const source = run.tarballs.get(builder.name);
  if (!source) throw new Error(`no package from ${builder.name}`);
  const dest = `.paseo/artifacts/${path.basename(source)}`;
  const sha256 = (file: string) =>
    `{ sha256sum 2>/dev/null || shasum -a 256; } < ${file} | cut -d' ' -f1`;
  log.line(`shipping ${path.basename(source)} from ${builder.name}`);
  const want = (await runLocal(hostCommand(builder, run.self.name, sha256(source)), log)).trim();
  await runLocal(
    `${hostCommand(builder, run.self.name, `cat ${source}`)} | ${hostCommand(target, run.self.name, `mkdir -p ~/.paseo/artifacts && cat > ~/${dest}`)}`,
    log,
  );
  const got = (await runLocal(hostCommand(target, run.self.name, sha256(`~/${dest}`)), log)).trim();
  if (!want || want !== got) throw new Error(`checksum mismatch shipping to ${target.name}`);
  return `~/${dest}`;
}

const switches = (plan: HostPlan) => plan.daemon || plan.app;

/** Build or install Paseo.app from the checkout on the MacBook. */
async function desktopApp(
  run: Run,
  host: Host,
  step: "build" | "install",
  log: Log,
): Promise<void> {
  await runScript(host, run.self.name, hostScript(run, "desktop-app.sh"), {
    log,
    cwd: repoDir(run, host),
    args: [step],
  });
}

/**
 * One job per host. Each prepares everything that takes time, passes the gate together with the
 * others, and then switches: the app and the daemon first, then the services beside them.
 */
function jobsFor(run: Run, plans: HostPlan[], gate: SwitchGate): Job[] {
  const jobs: Job[] = [];
  const packaged = new Map<string, PromiseWithResolvers<void>>();
  for (const { build, host } of plans) {
    if (!build) continue;
    const done = Promise.withResolvers<void>();
    // The builder's own job reports the failure; without a target nobody else waits for it.
    done.promise.catch(() => {});
    packaged.set(host.name, done);
  }
  const leavesGate =
    (host: Host, work: (log: Log) => Promise<void>) =>
    async (log: Log): Promise<void> => {
      try {
        await work(log);
      } finally {
        gate.leave(host.name);
        packaged.get(host.name)?.reject(new Error(`no package from ${host.name}`));
      }
    };
  for (const plan of plans) {
    const { host } = plan;
    const remote = host.name !== run.self.name;
    if (host.role === "builder") {
      jobs.push({
        name: host.name,
        run: leavesGate(host, async (jobLog) => {
          if (remote || plan.build) {
            await runScript(host, run.self.name, hostScript(run, "sync-checkout.sh"), {
              log: jobLog,
              cwd: repoDir(run, host),
              env: { EXPECT: run.head, BRANCH, FETCH: remote ? "1" : "0" },
            });
          }
          await prepareHost(run, host, plan, jobLog);
          if (plan.build) await buildStep(run, host, jobLog);
          packaged.get(host.name)?.resolve();
          const tarball = run.tarballs.get(host.name) ?? "";
          const isDesktop = host.daemon === "desktop";
          if (plan.app) await desktopApp(run, host, "build", jobLog);
          if (plan.daemon && !isDesktop) await activate(run, host, "unpack", tarball, jobLog);
          if (switches(plan)) await gate.pass(host.name);
          if (plan.app) {
            await desktopApp(run, host, "install", jobLog);
            await stamp(run, host, jobLog, { app: run.head });
          }
          if (plan.daemon) {
            if (isDesktop) {
              await runScript(host, run.self.name, hostScript(run, "desktop-daemon.sh"), {
                log: jobLog,
                cwd: repoDir(run, host),
              });
            } else await activate(run, host, "activate", tarball, jobLog);
            await stamp(run, host, jobLog, { daemon: run.head });
          }
          await hostServices(run, host, plan, jobLog);
          if (plan.ios) {
            await runScript(host, run.self.name, hostScript(run, "ios-app.sh"), {
              log: jobLog,
              cwd: repoDir(run, host),
              env: { SOURCE: `${BRANCH} ${run.head.slice(0, 9)}` },
            });
            await stamp(run, host, jobLog, { ios: run.head });
          }
          if (plan.routine) await stamp(run, host, jobLog, { complete: run.head });
        }),
      });
      continue;
    }
    const builder = run.hosts.find((candidate) => candidate.name === host.buildFrom) as Host;
    jobs.push({
      name: host.name,
      run: leavesGate(host, async (jobLog) => {
        await prepareHost(run, host, plan, jobLog);
        if (plan.daemon) {
          await packaged.get(builder.name)?.promise;
          const tarball = await ship(run, builder, host, jobLog);
          await activate(run, host, "unpack", tarball, jobLog);
          await gate.pass(host.name);
          await activate(run, host, "install", tarball, jobLog);
          // Before (re)start: listen on the inventory address (a moved host
          // binds its new IP), and a new host's password and fleet config.
          const password = process.env[passwordVar(host.name)] ?? "";
          await runScript(
            host,
            run.self.name,
            'umask 077; mkdir -p ~/.paseo; touch ~/.paseo/deploy.env; { grep -v "^PASEO_PASSWORD=" ~/.paseo/deploy.env || true; echo "PASEO_PASSWORD=$PW"; } > ~/.paseo/deploy.env.tmp && mv ~/.paseo/deploy.env.tmp ~/.paseo/deploy.env',
            { log: jobLog, env: { PW: password } },
          );
          await writeConfig(
            run,
            host,
            {
              ...configPayload(run, host),
              listen: `${host.address}:${host.port}`,
              initPassword: password,
            },
            jobLog,
          );
          await activate(run, host, "activate", tarball, jobLog);
          await stamp(run, host, jobLog, { daemon: run.head, address: host.address });
        }
        await hostServices(run, host, plan, jobLog);
        if (plan.services.includes("omp-proxy") && run.self.platform !== "linux-arm64") {
          jobLog.line("omp services skipped: omp-proxy builds only on a linux-arm64 deploy host");
        } else if (plan.services.includes("omp-proxy")) {
          jobLog.line("omp services (auth broker, proxy, refresher)");
          const ompTarget = plan.omp?.to;
          if (!ompTarget) throw new Error("omp is not installed, so omp-proxy cannot match it");
          await runLocal(`bash ${path.join(ROOT, "scripts/omp-proxy/deploy-prod.sh")}`, jobLog, {
            ...process.env,
            OMP_TARGET_VERSION: ompTarget,
            PASEO_PROD_HOST: host.ssh,
          });
          await stamp(run, host, jobLog, { "omp-proxy": run.head, "omp-proxy-omp": ompTarget });
        }
      }),
    });
  }
  return jobs;
}

/** Long enough to tell people and to see which agents are in the middle of something. */
const SWITCH_NOTICE_MS = 120_000;

/** The gate for the hosts of `plans` that switch. A delivery to the MacBook alone needs no notice. */
function switchGate(plans: HostPlan[], options: Options, log: Log): SwitchGate {
  const hosts = plans.filter(switches).map(({ host }) => host.name);
  const hasNotice = options.mode === "all" && !options.pending && !options.now;
  const noticeMs = hasNotice ? SWITCH_NOTICE_MS : 0;
  return new SwitchGate(hosts, async (ready) => {
    log.line(`ready: ${ready.join(", ")}; switching together in ${noticeMs / 1000} seconds`);
    for (const { host, omp } of plans) {
      if (omp && omp.from !== omp.to) {
        log.line(`  ${host.name}: ${describeOmpChange(omp, Date.now())}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, noticeMs));
    log.line("switching now");
  });
}

/**
 * Central config (`~/.paseo/mission-control/central-config.json`) is per host and
 * nothing replicates it, so the deploy host's copy is the fleet's source: a host
 * that was offline when it changed (macbook kept a dead itsaplan URL for days)
 * catches up on the next config sync. Written atomically; contents never logged.
 */
async function syncCentralConfig(run: Run, host: Host, log: Log): Promise<void> {
  const src = path.join(PASEO_HOME, "mission-control", "central-config.json");
  if (host.name === run.self.name || !existsSync(src)) return;
  const content = readFileSync(src, "utf8");
  JSON.parse(content); // never ship a corrupt file
  const file = "$HOME/.paseo/mission-control/central-config.json";
  await runScript(
    host,
    run.self.name,
    `umask 077; mkdir -p "$(dirname "${file}")" && cat > "${file}.tmp-$$" && mv "${file}.tmp-$$" "${file}"`,
    { log, input: content },
  );
}

/** Peers + web UI on every reachable daemon, then reload. */
async function syncConfig(run: Run, reachable: string[], log: Log): Promise<string[]> {
  const failed: string[] = [];
  for (const host of run.hosts.filter((candidate) => reachable.includes(candidate.name))) {
    try {
      const configLog = new Log(path.join(log.file, "..", `config-${host.name}.log`), false);
      await writeConfig(run, host, configPayload(run, host), configLog);
      await syncCentralConfig(run, host, configLog);
      await runScript(
        host,
        run.self.name,
        `[ -x "$HOME/.local/bin/paseo" ] || { echo "no daemon installed"; exit 0; }
set -a; [ -f "$HOME/.paseo/deploy.env" ] && . "$HOME/.paseo/deploy.env"; set +a
"$HOME/.local/bin/paseo" daemon reload --home "$HOME/.paseo"`,
        { log: configLog },
      );
      log.line(`  ${host.name}: config written, daemon reloaded`);
    } catch (error) {
      log.line(`  ${host.name}: config sync FAILED (${(error as Error).message})`);
      failed.push(`config:${host.name}`);
    }
  }
  return failed;
}

/** Publish the web export this host's build step just made (HEAD) to Vercel. */
function vercelJob(run: Run, runDir: string): Job {
  return {
    name: "vercel",
    after: [run.self.name],
    run: async (log) => {
      const staging = path.join(runDir, "vercel");
      await runLocal(
        `mkdir -p '${staging}' && cp -a '${ROOT}/packages/app/dist/.' '${staging}/'
cp '${ROOT}/packages/app/vercel.json' '${staging}/vercel.json'
cd '${staging}' && pnpm dlx vercel@latest link --yes --project paseo-web >/dev/null && pnpm dlx vercel@latest deploy --prod --yes --archive=tgz`,
        log,
      );
      rmSync(staging, { recursive: true, force: true });
      writeFileSync(VERCEL_STATE, run.head);
    },
  };
}

/** The MacBook's name, and what it was owed when this run started. */
interface MacbookPart {
  name: string;
  owed: Pending | null;
}

/** With --pending, the run takes over what the run that missed the MacBook was asked to do. */
function macbookPart(options: Options, hosts: Host[]): MacbookPart {
  const name = hosts.find((host) => host.daemon === "desktop")?.name ?? "";
  const owed = readPending(PENDING_FILE);
  if (options.pending) {
    if (!owed || !name) die("nothing is pending for the MacBook");
    options.mode = owed.mode;
    options.force = owed.force;
    options.hosts = [name];
    owed.triedAt = new Date().toISOString();
    if (!options.dryRun) writePending(PENDING_FILE, owed);
  }
  return { name, owed };
}

/** The pending commit, or the branch after the git steps. */
function commitToShip(options: Options, owed: Pending | null, log: Log): string {
  if (options.pending && owed) return owed.commit;
  if (!options.dryRun) syncGit(options, log);
  return git("rev-parse", "HEAD");
}

/** Notes what the MacBook is owed after a run that ended with `outcome` for it. */
function settle(
  outcome: Outcome,
  { name, owed }: MacbookPart,
  options: Options,
  head: string,
  log: Log,
): void {
  const pending = pendingAfter({
    outcome,
    previous: owed,
    delivering: options.pending,
    commit: head,
    mode: options.mode,
    force: options.force,
    now: new Date().toISOString(),
  });
  writePending(PENDING_FILE, pending);
  if (pending && outcome !== "left out")
    log.line(`pending: ${name} gets ${pending.commit.slice(0, 9)} when it is back`);
}

/** The stamp a finished run of each mode leaves on the MacBook. */
const DONE_STAMP = { all: "complete", desktop: "app", ios: "ios" } as const;

function alreadyHas(state: HostState | undefined, mode: DeployMode, head: string): boolean {
  const received = state?.[DONE_STAMP[mode]];
  return received !== undefined && contains(received, head);
}

/** Whether the run manages omp on any host. */
function managesOmp(options: Options, hosts: Host[]): boolean {
  if (options.mode !== "all") return false;
  return hosts.some(
    (host) =>
      (options.hosts.length === 0 || options.hosts.includes(host.name)) &&
      host.services.some((service) => service === "omp" || service === "omp-proxy"),
  );
}

function checkHostNames(names: string[], hosts: Host[]): void {
  for (const name of names) {
    if (!hosts.some((host) => host.name === name))
      die(`--hosts: "${name}" is not in the inventory`);
  }
}

function report(run: Run, unreachable: string[], failed: string[], log: Log): void {
  if (unreachable.length > 0) log.line(`unreachable, not deployed: ${unreachable.join(", ")}`);
  if (failed.length > 0) {
    log.line(`deploy FAILED: ${failed.join(", ")} (logs in ${run.runDir})`);
    process.exitCode = 1;
  } else {
    log.line(`deploy complete (${run.head.slice(0, 9)})`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const options = parseArgs(argv);
  if (options.pending && !readPending(PENDING_FILE)) {
    console.log("nothing is pending for the MacBook");
    return;
  }
  if (!options.foreground && !options.child && !options.dryRun) detach(argv);

  const runDir =
    options.child || path.join(LOG_ROOT, `run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(runDir, { recursive: true });
  const log = new Log(path.join(runDir, "deploy.log"), !options.child);
  if (!options.dryRun) {
    takeLock();
    linkLatest(runDir);
  }
  loadDeployEnv();

  const hosts = loadInventory();
  const self = selfHost(hosts);
  const macbook = macbookPart(options, hosts);
  checkHostNames(options.hosts, hosts);
  log.line(
    `deploy ${argv.filter((arg) => arg !== "--child" && arg !== options.child).join(" ")} from ${self.name}`,
  );

  const head = commitToShip(options, macbook.owed, log);
  const wanted = managesOmp(options, hosts) ? await wantedOmp(options.ompVersion, log) : null;
  if (!options.dryRun) ensurePasswords(hosts, log);

  const { states, ompVersions, reachable } = await readStates(
    options.pending ? hosts.filter((host) => host.name === macbook.name) : hosts,
    self.name,
    log,
  );
  const vercelState = existsSync(VERCEL_STATE)
    ? readFileSync(VERCEL_STATE, "utf8").trim()
    : undefined;
  const plan = makePlan({
    hosts,
    self: self.name,
    mode: options.mode,
    selected: options.hosts,
    force: options.force,
    skipIos: options.skipIos,
    reachable,
    states,
    vercelState,
    vercelEnabled: Boolean(process.env.VERCEL_TOKEN),
    ompVersions,
    wantedOmp: wanted,
    changed: (component, since) => changedSince(component, since, head),
  });
  log.line(`plan for ${head.slice(0, 9)}:\n${describePlan(plan, Date.now()).join("\n")}`);
  if (options.dryRun) return;
  if (options.pending && alreadyHas(states[macbook.name], options.mode, head)) {
    settle("delivered", macbook, options, head, log);
    log.line(`${macbook.name} already has ${head.slice(0, 9)}`);
    return;
  }
  if (options.mode !== "all" && !plan.hosts.some((hostPlan) => hostPlan.app || hostPlan.ios)) {
    if (macbook.name) settle("offline", macbook, options, head, log);
    die(`${options.mode}: the MacBook is unreachable`);
  }

  const run: Run = { self, hosts, head, states, tarballs: new Map(), runDir };
  const jobs = jobsFor(run, plan.hosts, switchGate(plan.hosts, options, log));
  if (plan.vercel) jobs.push(vercelJob(run, runDir));
  const { failed, lost } = await runJobs(jobs, log, runDir);
  const outcome = outcomeFor(macbook.name, {
    planned: plan.hosts.map(({ host }) => host.name),
    offline: [...plan.unreachable, ...lost],
    failed,
  });
  settle(outcome, macbook, options, head, log);
  if (plan.config) {
    log.line("syncing peers + web UI, reloading daemons");
    failed.push(...(await syncConfig(run, reachable, log)));
  }

  report(run, plan.unreachable, failed, log);
}

await main();
