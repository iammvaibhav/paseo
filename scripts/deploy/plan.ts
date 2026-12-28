// What a deploy does to each host, decided before anything runs.
//
// Each host stores the commit it last received per component in
// ~/.paseo/deploy-state.json. A component is redeployed only when a file in its
// paths changed since that commit (or it was never deployed, or --force). So a
// UI-only commit rebuilds the desktop app and Vercel but restarts no daemon.
import type { Host, Service } from "./inventory.ts";
import type { OmpChange, WantedOmp } from "./omp.ts";
import { describeOmpChange, ompChangeFor } from "./omp.ts";

const NOT_TESTS = [
  ":(exclude,glob)**/*.test.*",
  ":(exclude,glob)**/*.spec.*",
  ":(exclude,glob)**/e2e/**",
];

// What the daemon runs. Dependency changes always show up in pnpm-lock.yaml;
// deploy tooling (scripts/deploy/**) changes how a release is installed, not
// what it runs, so it never restarts a daemon on its own.
const DAEMON_PATHS = [
  "packages/server",
  "packages/cli",
  "packages/client",
  "packages/protocol",
  "packages/relay",
  "packages/highlight",
  "packages/plugin",
  "pnpm-lock.yaml",
  "patches",
];

const APP_UI_PATHS = ["packages/app", "packages/expo-two-way-audio"];

/** What the app's JavaScript bundle is built from (web export and iOS app). */
const APP_BUNDLE_PATHS = [
  ...APP_UI_PATHS,
  "packages/client",
  "packages/protocol",
  "packages/highlight",
  "packages/plugin",
  "packages/relay",
  "pnpm-lock.yaml",
];

/**
 * Native-only parts of packages/app: the web export (Paseo.app's UI and Vercel) never bundles
 * them, so a change there must not rebuild the desktop app on the MacBook.
 */
const NATIVE_ONLY_APP_PATHS = [
  ":(exclude)packages/app/gpui",
  ":(exclude)packages/app/fastlane",
  ":(exclude)packages/app/maestro",
  ":(exclude)packages/app/perf",
  ":(exclude,glob)packages/app/modules/*/ios/**",
  ":(exclude,glob)packages/app/modules/*/android/**",
  ":(exclude,glob)packages/app/modules/*/cpp/**",
];

/** Git pathspecs per component. */
export const COMPONENT_PATHS = {
  daemon: [...DAEMON_PATHS, ...NOT_TESTS],
  // The desktop app bundles the daemon, so daemon changes rebuild it too.
  app: [
    ...DAEMON_PATHS,
    ...APP_UI_PATHS,
    "packages/desktop",
    ...NOT_TESTS,
    ...NATIVE_ONLY_APP_PATHS,
  ],
  vercel: [...APP_BUNDLE_PATHS, ...NOT_TESTS, ...NATIVE_ONLY_APP_PATHS],
  // iOS app built on the MacBook and published to ios.thevm.space.
  ios: [...APP_BUNDLE_PATHS, "patches", ...NOT_TESTS],
  "code-server": ["scripts/code-server"],
  "omp-proxy": ["scripts/omp-proxy", "plugins"],
} satisfies Record<string, string[]>;

export type Component = keyof typeof COMPONENT_PATHS;

/** all: whatever changed; desktop: only Paseo.app; ios: only the iOS app. */
export type DeployMode = "all" | "desktop" | "ios";

/** Services that are redeployed only when their files changed. */
const TRACKED_SERVICES: Partial<Record<Service, Component>> = {
  "code-server": "code-server",
  "omp-proxy": "omp-proxy",
};

/** Per-host record of what it last received: component → commit. `complete`: the last commit whose whole deploy finished. */
export type HostState = Partial<
  Record<Component | "omp-proxy-omp" | "address" | "complete", string>
>;

export interface PlanInput {
  hosts: Host[];
  self: string;
  mode: DeployMode;
  /** --hosts; empty = every host. */
  selected: string[];
  force: boolean;
  /** --no-ios: leave the iPhone app for a later run. */
  skipIos?: boolean;
  /** Hosts whose state could be read over ssh. */
  reachable: string[];
  states: Record<string, HostState>;
  vercelState: string | undefined;
  vercelEnabled: boolean;
  /** Each host's installed omp; missing = none. */
  ompVersions: Record<string, string>;
  /** null: leave omp as it is everywhere. */
  wantedOmp: WantedOmp | null;
  /** True when a file of `component` changed since `since` (undefined = never deployed). */
  changed: (component: Component, since: string | undefined) => boolean;
}

export interface HostPlan {
  host: Host;
  /** Linux: activate a new package (restart). Desktop: restart after the app install. */
  daemon: boolean;
  /** Desktop builder: build + install Paseo.app. */
  app: boolean;
  /** Desktop builder: build the iOS app and publish it to ios.thevm.space. */
  ios: boolean;
  /** Builder: sync checkout + build + package (also for its targets or Vercel). */
  build: boolean;
  /** Tracked services whose files changed. */
  services: Service[];
  /** Idempotent per-run steps (omp plugins, stall cron, watch). */
  routine: boolean;
  /** The host's omp before and after this run, on hosts whose omp deploy manages. */
  omp?: OmpChange;
}

export interface Plan {
  hosts: HostPlan[];
  unreachable: string[];
  /** Publish the web app export to Vercel. */
  vercel: boolean;
  /** Write peers + web UI to every reachable daemon and reload. */
  config: boolean;
}

/** The proxy links omp's native modules, so it is rebuilt with every change of its host's omp. */
function proxyIsStale(omp: OmpChange | undefined, state: HostState): boolean {
  return omp !== undefined && (omp.from !== omp.to || state["omp-proxy-omp"] !== omp.to);
}

/** What a selected, reachable host needs on its own (builds are added later). */
function planHost(input: PlanInput, host: Host): HostPlan {
  const plan: HostPlan = {
    host,
    daemon: false,
    app: false,
    ios: false,
    build: false,
    services: [],
    routine: false,
  };
  if (input.mode !== "all") {
    plan.app = input.mode === "desktop" && host.daemon === "desktop";
    plan.ios = input.mode === "ios" && host.daemon === "desktop";
    return plan;
  }
  const state = input.states[host.name] ?? {};
  const due = (component: Component) => input.force || input.changed(component, state[component]);
  plan.routine = true;
  // A target needs its builder's package; without the builder it keeps running what it has.
  const builderReachable = host.role === "builder" || input.reachable.includes(host.buildFrom);
  // A target that moved to a new address restarts to bind it (unset = never recorded).
  const moved =
    host.role === "target" && state.address !== undefined && state.address !== host.address;
  plan.daemon = builderReachable && (due("daemon") || moved);
  plan.app = host.daemon === "desktop" && due("app");
  plan.ios = host.daemon === "desktop" && !input.skipIos && due("ios");
  if (host.services.includes("omp") || host.services.includes("omp-proxy")) {
    plan.omp = ompChangeFor(input.ompVersions[host.name], input.wantedOmp);
  }
  for (const service of host.services) {
    const component = TRACKED_SERVICES[service];
    const ompStale = service === "omp-proxy" && proxyIsStale(plan.omp, state);
    if (component && (due(component) || ompStale)) plan.services.push(service);
  }
  return plan;
}

/** Vercel ships the web export a Linux builder makes; publish from that host only. */
function publishesVercel(input: PlanInput, self: Host | undefined): boolean {
  if (input.mode !== "all" || !input.vercelEnabled) return false;
  if (self?.role !== "builder" || self.daemon !== "systemd") return false;
  return input.force || input.changed("vercel", input.vercelState);
}

export function makePlan(input: PlanInput): Plan {
  const reachable = new Set(input.reachable);
  const selected = input.hosts.filter((host) =>
    input.mode === "all"
      ? input.selected.length === 0 || input.selected.includes(host.name)
      : host.daemon === "desktop",
  );
  const plans = new Map<string, HostPlan>();
  for (const host of selected) {
    if (reachable.has(host.name)) plans.set(host.name, planHost(input, host));
  }

  const vercel = publishesVercel(input, plans.get(input.self)?.host);

  // A Linux builder builds when it, one of its targets, or Vercel needs a build.
  // A builder that is not selected still builds for its selected targets.
  for (const host of input.hosts) {
    if (host.role !== "builder" || host.daemon !== "systemd" || !reachable.has(host.name)) continue;
    const needed =
      plans.get(host.name)?.daemon ||
      (vercel && host.name === input.self) ||
      input.hosts.some(
        (target) => target.buildFrom === host.name && plans.get(target.name)?.daemon,
      );
    if (!needed) continue;
    const plan = plans.get(host.name) ?? {
      host,
      daemon: false,
      app: false,
      ios: false,
      build: false,
      services: [],
      routine: false,
    };
    plan.build = true;
    plans.set(host.name, plan);
  }

  return {
    hosts: input.hosts.flatMap((host) => plans.get(host.name) ?? []),
    unreachable: selected.filter((host) => !reachable.has(host.name)).map((host) => host.name),
    vercel,
    config: input.mode === "all" && plans.size > 0,
  };
}

export function describePlan(plan: Plan, now: number): string[] {
  const lines: string[] = [];
  for (const { host, daemon, app, ios, build, services, routine, omp } of plan.hosts) {
    const work: string[] = [];
    if (build) work.push("build + package");
    if (app) work.push("build + install Paseo.app");
    if (ios) work.push("build iOS app + publish to ios.thevm.space");
    if (daemon)
      work.push(host.daemon === "desktop" ? "restart daemon" : "activate new runtime (restart)");
    if (services.length > 0) work.push(`update ${services.join(", ")}`);
    if (omp && omp.from !== omp.to) work.push(describeOmpChange(omp, now));
    if (routine && host.services.includes("omp")) work.push("omp plugins");
    lines.push(
      `  ${host.name.padEnd(12)} ${work.length > 0 ? work.join("; ") : "nothing changed"}`,
    );
  }
  for (const name of plan.unreachable) lines.push(`  ${name.padEnd(12)} UNREACHABLE (skipped)`);
  if (plan.vercel) lines.push("  vercel       publish web app");
  if (plan.config) lines.push("  all daemons  peers + web UI, then `paseo daemon reload`");
  return lines;
}
