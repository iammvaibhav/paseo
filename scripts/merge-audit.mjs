#!/usr/bin/env node
// Finds fork features an upstream merge replaced without anyone noticing.
//
//   node scripts/merge-audit.mjs <merge commit> [--result <rev>]
//
// A lost feature rarely breaks a build. Its code stays, compiles and is tested; only the one place
// that showed it now shows upstream's version. So this compares the fork just before the merge with
// the result (HEAD by default) and lists:
//
//   1. exports the fork used, that upstream does not have, and that nothing uses any more. These
//      fail the audit: wire each in again, or delete it if the feature was dropped on purpose.
//   2. app routes that rendered a screen and only redirect now, for a look
//   3. fork exports used in fewer files than before, for a look
//
// What this cannot see: a component that is still used, but only on wide screens. The checks in
// scripts/verify/checks that open a feature at phone width cover that.
import { execFileSync } from "node:child_process";
import { isMainModule } from "./is-main-module.mjs";

const SOURCE = /^(?:packages\/[^/]+\/(?:src|modules)|plugins)\/.*\.(?:tsx?|jsx?|mjs)$/;
const NOT_PRODUCTION =
  /\.(?:test|spec|bench|d)\.|\/(?:e2e|__tests__|testing|test-utils|dist)\/|\/testing\.|\/test-utils\.|generated/;
const ROUTES = "packages/app/src/app/";
const EXPORT =
  /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|class)\s+([A-Za-z_]\w+)/g;

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, maxBuffer: 1 << 30 });
}

/** Every production source file of a revision, without comments and import lines. */
function readTree(cwd, rev) {
  const files = git(cwd, ["ls-tree", "-r", "--name-only", rev])
    .toString()
    .split("\n")
    .filter((file) => SOURCE.test(file) && !NOT_PRODUCTION.test(file));
  const blobs = git(cwd, ["cat-file", "--batch"], files.map((file) => `${rev}:${file}`).join("\n"));
  const tree = new Map();
  let offset = 0;
  for (const file of files) {
    const headerEnd = blobs.indexOf(10, offset);
    const size = Number(blobs.subarray(offset, headerEnd).toString().split(" ").at(-1));
    const text = blobs.subarray(headerEnd + 1, headerEnd + 1 + size).toString();
    offset = headerEnd + 1 + size + 1;
    tree.set(
      file,
      text
        .replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*$/gm, "")
        .replace(/^[ \t]*\/\/.*$/gm, "")
        .replace(/^\s*import\s[^;"']*?from\s*["'][^"']+["'];?/gm, "")
        .replace(/^\s*export\s+(?:type\s+)?\{[^}]*\}\s*from\s*["'][^"']+["'];?/gm, ""),
    );
  }
  return tree;
}

/** Exported names with the files that declare and the files that use them. */
function indexExports(tree) {
  const names = new Map();
  for (const [file, text] of tree) {
    for (const [, name] of text.matchAll(EXPORT)) {
      if (!names.has(name)) names.set(name, { declaredIn: new Set(), usedIn: new Set() });
      names.get(name).declaredIn.add(file);
    }
  }
  for (const [file, text] of tree) {
    const counts = new Map();
    for (const [word] of text.matchAll(/[A-Za-z_]\w+/g)) {
      if (names.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    for (const [name, count] of counts) {
      const entry = names.get(name);
      if (count > (entry.declaredIn.has(file) ? 1 : 0)) entry.usedIn.add(file);
    }
  }
  return names;
}

const redirectsOnly = (text) => /<Redirect\b/.test(text) && !/<[A-Z]\w*Screen\b/.test(text);
const rendersScreen = (text) => /<[A-Z]\w*Screen\b/.test(text);

export function auditMerge({ cwd, before, upstream, result }) {
  const beforeTree = readTree(cwd, before);
  const resultTree = readTree(cwd, result);
  const beforeExports = indexExports(beforeTree);
  const resultExports = indexExports(resultTree);
  const upstreamExports = indexExports(readTree(cwd, upstream));

  const unused = [];
  const fewer = [];
  for (const [name, now] of resultExports) {
    const then = beforeExports.get(name);
    if (!then?.usedIn.size || upstreamExports.has(name)) continue;
    const declaredIn = [...now.declaredIn].join(", ");
    if (now.usedIn.size === 0) {
      unused.push({ name, declaredIn, usedBefore: [...then.usedIn] });
    } else if (now.usedIn.size < then.usedIn.size) {
      const gone = [...then.usedIn].filter((file) => !now.usedIn.has(file));
      fewer.push({ name, declaredIn, gone });
    }
  }

  const redirected = [...beforeTree]
    .filter(([file, text]) => file.startsWith(ROUTES) && rendersScreen(text))
    .map(([file]) => file)
    .filter((file) => redirectsOnly(resultTree.get(file) ?? ""));

  return { unused, redirected, fewer };
}

function main(args) {
  const cwd = process.cwd();
  const resultFlag = args.indexOf("--result");
  const result = resultFlag === -1 ? "HEAD" : args[resultFlag + 1];
  const merge = args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--result");
  const parents = merge
    ? git(cwd, ["log", "-1", "--format=%P", merge]).toString().trim().split(" ")
    : [];
  if (parents.length !== 2 || !result) {
    console.error("Usage: node scripts/merge-audit.mjs <merge commit> [--result <rev>]");
    return 2;
  }
  const [before, upstream] = parents;
  const { unused, redirected, fewer } = auditMerge({ cwd, before, upstream, result });

  console.log(`Have a look: fork code used in fewer files than before (${fewer.length})`);
  for (const { name, gone } of fewer) console.log(`  ${name}: no longer in ${gone.join(", ")}`);
  console.log(`\nHave a look: pages that only redirect now (${redirected.length})`);
  for (const file of redirected) console.log(`  ${file}`);
  console.log(`\nLost: fork code nothing uses any more (${unused.length})`);
  for (const { name, declaredIn, usedBefore } of unused) {
    console.log(`  ${name} (${declaredIn}), before in ${usedBefore.join(", ")}`);
  }
  return unused.length > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
