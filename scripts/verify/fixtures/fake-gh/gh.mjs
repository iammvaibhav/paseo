#!/usr/bin/env node
// Stands in for the GitHub CLI in verification stacks: every branch that starts with `pr-<number>`
// has an open pull request with that number. Put this directory first on PATH to use it.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) {
  appendFileSync(process.env.FAKE_GH_LOG, `${process.cwd()} ${args.slice(0, 2).join(" ")}\n`);
}
const git = (...input) => execFileSync("git", input, { encoding: "utf8" }).trim();

if (args[0] === "pr" && (args[1] === "view" || args[1] === "list")) {
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const number = Number(/^pr-(\d+)/.exec(branch)?.[1] ?? 0);
  if (!number) {
    if (args[1] === "list") {
      console.log("[]");
      process.exit(0);
    }
    console.error(`no pull requests found for branch "${branch}"`);
    process.exit(1);
  }
  const [, owner, repo] = /github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/.exec(
    // `remote get-url` would apply the fixture's url.insteadOf rewrite.
    git("config", "remote.origin.url"),
  );
  const pullRequest = {
    number,
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    title: git("log", "-1", "--format=%s"),
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: branch,
    headRefOid: git("rev-parse", "HEAD"),
    updatedAt: "2026-12-23T00:00:00Z",
    mergedAt: null,
    reviewDecision: "",
    mergeable: "MERGEABLE",
    headRepositoryOwner: { login: owner },
  };
  console.log(JSON.stringify(args[1] === "list" ? [pullRequest] : pullRequest));
} else if (args[0] === "api") {
  console.log('{"data":{}}');
} else if (args[0] === "--version") {
  console.log("gh version 2.80.0 (fake)");
}
