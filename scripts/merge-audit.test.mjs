import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { auditMerge } from "./merge-audit.mjs";

const HISTORY = "packages/app/src/screens/history-screen.tsx";
const HISTORY_ROUTE = "packages/app/src/app/history.tsx";
const BAR = "packages/app/src/bar.tsx";
const FOOTER = "packages/app/src/footer.tsx";
const GAUGE = "packages/app/src/gauge.tsx";

const historyScreen = (text) => `export function HistoryScreen() { return "${text}"; }\n`;
const component = (name, body) => `export function ${name}() { return ${body}; }\n`;

test("names the fork code and the page a merge left unused", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-merge-audit-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd })
      .toString()
      .trim();
  const commit = (files, message) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      if (text === null) rmSync(path.join(cwd, file));
      else writeFileSync(path.join(cwd, file), text);
    }
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q", "-b", "upstream");
    commit(
      {
        [HISTORY]: historyScreen("upstream"),
        [HISTORY_ROUTE]: component("Route", "<HistoryScreen />"),
        [BAR]: component("Bar", "<Search />"),
        [FOOTER]: component("Footer", "<Bar />"),
      },
      "base",
    );
    git("checkout", "-qb", "fork");
    const before = commit(
      {
        [HISTORY]: historyScreen("fork"),
        [GAUGE]: component("Gauge", '"usage"'),
        [BAR]: component("Bar", "<Gauge />"),
        [FOOTER]: component("Footer", "<Gauge />"),
      },
      "the fork's own history and gauge",
    );
    git("checkout", "-q", "upstream");
    const upstream = commit(
      {
        [HISTORY]: null,
        [HISTORY_ROUTE]: component("Route", '<Redirect href="/" />'),
        [BAR]: component("Bar", "<NewSearch />"),
      },
      "remove history, rebuild the bar",
    );
    // The merge keeps the fork's screen file but takes upstream's route and bar.
    git("checkout", "-q", "fork");
    const result = commit(
      {
        [HISTORY_ROUTE]: component("Route", '<Redirect href="/" />'),
        [BAR]: component("Bar", "<NewSearch />"),
      },
      "merge result",
    );

    const { unused, redirected, fewer } = auditMerge({ cwd, before, upstream, result });

    assert.deepEqual(unused, [
      { name: "HistoryScreen", declaredIn: HISTORY, usedBefore: [HISTORY_ROUTE] },
    ]);
    assert.deepEqual(redirected, [HISTORY_ROUTE]);
    assert.deepEqual(fewer, [{ name: "Gauge", declaredIn: GAUGE, gone: [BAR] }]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
