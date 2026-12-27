import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Outcome, Pending } from "./pending.ts";
import { outcomeFor, pendingAfter } from "./pending.ts";

const older: Pending = { commit: "older", mode: "all", force: false, since: "yesterday" };

function after(outcome: Outcome, overrides: Partial<Parameters<typeof pendingAfter>[0]> = {}) {
  return pendingAfter({
    outcome,
    previous: null,
    delivering: false,
    commit: "newer",
    mode: "all",
    force: false,
    now: "today",
    ...overrides,
  });
}

describe("what is pending for the MacBook after a run", () => {
  const newer = { commit: "newer", mode: "all", force: false, since: "today" };

  test("offline: the run's commit, in place of an older one", () => {
    expect(after("offline")).toEqual(newer);
    expect(after("offline", { previous: older })).toEqual(newer);
  });

  test("delivered: nothing, also not the older one", () => {
    expect(after("delivered", { previous: older })).toBeNull();
  });

  test("left out: whatever was pending before", () => {
    expect(after("left out")).toBeNull();
    expect(after("left out", { previous: older })).toBe(older);
  });

  test("a step that failed there is not repeated, unless nobody watched the run", () => {
    expect(after("failed", { previous: older })).toBeNull();
    const tried = { ...older, triedAt: "just now" };
    expect(after("failed", { previous: tried, delivering: true })).toBe(tried);
  });

  test("offline again while delivering: the same commit, at once when it is back", () => {
    const tried = { ...older, triedAt: "just now" };
    expect(after("offline", { previous: tried, delivering: true })).toEqual(older);
  });

  test("an iOS-only run does not cancel a whole deploy that is still owed", () => {
    expect(after("offline", { previous: older, mode: "ios" })).toEqual(newer);
    expect(after("offline", { mode: "ios" })?.mode).toBe("ios");
  });

  test("lost halfway counts as offline, not as failed", () => {
    const run = { planned: ["mac"], offline: ["mac"], failed: ["mac"] };
    expect(outcomeFor("mac", run)).toBe("offline");
    expect(outcomeFor("mac", { ...run, offline: [] })).toBe("failed");
    expect(outcomeFor("mac", { ...run, offline: [], failed: [] })).toBe("delivered");
    expect(outcomeFor("mac", { planned: ["dev"], offline: [], failed: [] })).toBe("left out");
  });
});

/**
 * The real deploy.sh and watch on a fleet in a temp folder: this computer, and a MacBook that is a
 * folder behind a stand-in for ssh. The steps that build and install only write down their commit.
 */
describe("the MacBook comes back after a deploy", () => {
  const root = mkdtempSync(path.join(tmpdir(), "deploy-pending-"));
  const at = (...parts: string[]) => path.join(root, ...parts);
  const repo = at("repo");
  const pendingFile = at("home/.paseo/macbook-pending-deploy.json");
  const env = {
    ...process.env,
    HOME: at("home"),
    NVM_DIR: at("no-nvm"),
    PATH: `${at("bin")}${path.delimiter}${process.env.PATH}`,
    PASEO_HOST_PASSWORD_MACBOOK: "x",
    PASEO_HOST_PASSWORD_DEV: "x",
    VERCEL_TOKEN: "",
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env }).trim();
  const push = (note: string): string => {
    writeFileSync(at("repo/packages/app/index.ts"), `// ${note}\n`);
    git("add", "-A");
    git("commit", "-qm", note);
    git("push", "-q", "origin", "HEAD");
    return git("rev-parse", "HEAD");
  };
  const deploy = (...args: string[]) => {
    const command = [at("repo/scripts/deploy.sh"), "--foreground", "--now", ...args];
    const { stdout, stderr, status } = spawnSync("bash", command, { env, encoding: "utf8" });
    expect(stderr).toBe("");
    return `${stdout}exit ${status}`;
  };
  const watch = () =>
    execFileSync(process.execPath, [at("repo/scripts/macbook-redeploy-watch.mjs")], {
      env,
      encoding: "utf8",
    });
  /** The watch starts a deploy in the background. It settles the file, then gives its lock back. */
  const delivered = async () => {
    for (const file of [pendingFile, at("home/.paseo/deploy.lock")]) {
      await expect.poll(() => existsSync(file), { timeout: 20_000 }).toBe(false);
    }
  };
  const online = (is: boolean) =>
    is ? rmSync(at("offline"), { force: true }) : writeFileSync(at("offline"), "");
  const installed = () => {
    const file = at("mac/installed");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };

  beforeAll(() => {
    for (const dir of ["home/.paseo", "mac", "bin", "repo/packages/app", "repo/scripts/deploy"]) {
      mkdirSync(at(dir), { recursive: true });
    }
    writeFileSync(
      at("bin/ssh"),
      `#!/bin/bash
[ -e '${at("offline")}' ] && exit 255
for last; do :; done
HOME='${at("mac")}' bash -c "$last"
code=$?
[ -e '${at("offline")}' ] && exit 255
exit $code
`,
    );
    chmodSync(at("bin/ssh"), 0o755);
    writeFileSync(
      at("home/.paseo/fleet-hosts.json"),
      JSON.stringify({
        hosts: [
          {
            name: "macbook",
            ssh: "macbook",
            address: "10.0.0.1",
            platform: "darwin-arm64",
            role: "builder",
          },
          {
            name: "dev",
            ssh: "dev",
            address: "127.0.0.1",
            platform: "linux-arm64",
            role: "builder",
          },
        ],
      }),
    );
    writeFileSync(
      at("home/.gitconfig"),
      "[user]\n  name = t\n  email = t@example.com\n[safe]\n  directory = *\n",
    );
    const scripts = path.resolve(import.meta.dirname, "..");
    for (const file of ["deploy", "deploy.sh", "macbook-redeploy-watch.mjs"]) {
      cpSync(path.join(scripts, file), at("repo/scripts", file), { recursive: true });
    }
    const step = (name: string, body: string) =>
      writeFileSync(at("repo/scripts/deploy/host", name), body);
    step(
      "desktop-app.sh",
      `if [ -e "$HOME/tired" ]; then rm "$HOME/tired"; touch '${at("offline")}'; exit; fi
[ "$1" = install ] || exit 0
git rev-parse HEAD >> "$HOME/installed"
`,
    );
    for (const name of ["desktop-daemon.sh", "ios-app.sh", "host-config.cjs"]) step(name, "");
    execFileSync("git", ["init", "-q", "--bare", at("origin.git")]);
    execFileSync("git", ["init", "-q", "-b", "vaibhav/customizations", repo], { env });
    git("remote", "add", "origin", at("origin.git"));
    const first = push("first");
    execFileSync("git", [
      "clone",
      "-q",
      "-b",
      "vaibhav/customizations",
      at("origin.git"),
      at("mac/paseo"),
    ]);
    // Skips the dependency install: the lockfile did not change.
    writeFileSync(at("mac/.paseo-sync-ref"), `${first}\n`);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test(
    "it gets the deployed commit, not what was pushed since, and only once",
    { timeout: 60_000 },
    async () => {
      online(false);
      const deployed = push("deployed");
      const missed = deploy("--hosts", "macbook");
      expect(missed).toContain(`macbook gets ${deployed.slice(0, 9)} when it is back`);
      expect(missed).toContain("exit 0");
      push("pushed later");
      expect(watch()).toBe("");

      online(true);
      expect(watch()).toContain(`delivering ${deployed.slice(0, 9)}`);
      await delivered();
      expect(installed()).toEqual([deployed]);
      expect(existsSync(pendingFile)).toBe(false);

      // A push alone changes nothing on the MacBook.
      expect(watch()).toBe("");
      expect(installed()).toEqual([deployed]);

      // The next deploy takes it to the tip.
      const next = push("next deploy");
      deploy("--hosts", "macbook");
      expect(installed()).toEqual([deployed, next]);

      // Something is noted as owed that it has already: nothing to do.
      writeFileSync(
        pendingFile,
        JSON.stringify({ commit: deployed, mode: "all", force: false, since: "" }),
      );
      expect(deploy("--pending")).toContain(`macbook already has ${deployed.slice(0, 9)}`);
      expect(installed()).toEqual([deployed, next]);
      expect(existsSync(pendingFile)).toBe(false);
      expect(deploy("--pending")).toBe("nothing is pending for the MacBook\nexit 0");
    },
  );

  test(
    "it fell asleep halfway, with the commit checked out already",
    { timeout: 60_000 },
    async () => {
      const before = installed();
      const deployed = push("falls asleep");
      writeFileSync(at("mac/tired"), "");
      const lost = deploy("--hosts", "macbook");
      expect(lost).toContain(`macbook gets ${deployed.slice(0, 9)} when it is back`);
      expect(lost).toMatch(/deploy FAILED: macbook[^]*exit 1$/);
      expect(watch()).toBe("");
      expect(installed()).toEqual(before);

      online(true);
      expect(watch()).toContain(`delivering ${deployed.slice(0, 9)}`);
      await delivered();
      expect(installed()).toEqual([...before, deployed]);
    },
  );
});
