import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { forgetGitExecutable, resolveGitExecutable } from "./git-executable.js";

describe.skipIf(process.platform === "win32")("resolveGitExecutable", () => {
  let root: string;

  function dir(name: string, withGit = false): string {
    const directory = path.join(root, name);
    mkdirSync(directory, { recursive: true });
    if (withGit) {
      const git = path.join(directory, "git");
      writeFileSync(git, "#!/bin/sh\n");
      chmodSync(git, 0o755);
    }
    return directory;
  }

  beforeEach(() => {
    root = createTempDirSync("git-executable-");
    forgetGitExecutable();
  });

  afterEach(() => {
    forgetGitExecutable();
    removeTempDirSync(root);
  });

  test("returns the first executable git on PATH, skipping non-executable files", async () => {
    const notExecutable = dir("plain");
    writeFileSync(path.join(notExecutable, "git"), "not a program");
    const pathValue = [dir("empty"), notExecutable, dir("real", true), dir("later", true)].join(
      path.delimiter,
    );
    expect(await resolveGitExecutable(pathValue)).toBe(path.join(root, "real", "git"));
  });

  test("leaves the search to the OS when a cwd-relative entry comes before git", async () => {
    const real = dir("real", true);
    expect(await resolveGitExecutable([dir("empty"), "", real].join(path.delimiter))).toBe("git");
    expect(await resolveGitExecutable(["relative/bin", real].join(path.delimiter))).toBe("git");
  });

  test("a git installed earlier on PATH is picked up after the cache expires or is dropped", async () => {
    const early = dir("early");
    const pathValue = [early, dir("real", true)].join(path.delimiter);
    const start = 1_000_000;
    expect(await resolveGitExecutable(pathValue, start)).toBe(path.join(root, "real", "git"));

    dir("early", true);
    expect(await resolveGitExecutable(pathValue, start + 1_000)).toBe(
      path.join(root, "real", "git"),
    );
    expect(await resolveGitExecutable(pathValue, start + 5 * 60_000)).toBe(path.join(early, "git"));

    rmSync(path.join(early, "git"));
    forgetGitExecutable();
    expect(await resolveGitExecutable(pathValue, start + 5 * 60_000 + 1)).toBe(
      path.join(root, "real", "git"),
    );
  });
});
