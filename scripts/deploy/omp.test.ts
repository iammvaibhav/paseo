import { describe, expect, test } from "vitest";
import {
  describeOmpChange,
  isOmpVersion,
  newestAgedRelease,
  ompChangeFor,
  parseReleases,
} from "./omp.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-28T00:00:00Z");
const released = (version: string, age: number) => ({ version, publishedAt: NOW - age });
const aged = { version: "19.8.6", exact: false, publishedAt: NOW - 8 * DAY };

describe("which omp a deploy installs", () => {
  test("the newest release that is at least 7 days old", () => {
    const releases = [
      released("19.8.15", DAY / 24),
      released("19.8.10", 7 * DAY - 1),
      released("19.8.9", 7 * DAY),
      released("19.8.6", 8 * DAY),
    ];
    expect(newestAgedRelease(releases, NOW)?.version).toBe("19.8.9");
    expect(newestAgedRelease(releases.slice(0, 2), NOW)).toBeNull();
  });

  test("newest means the highest version, not the last one published", () => {
    const releases = [released("19.7.2", 8 * DAY), released("19.10.0", 9 * DAY)];
    expect(newestAgedRelease([...releases, released("19.9.1", 10 * DAY)], NOW)?.version).toBe(
      "19.10.0",
    );
  });

  test("a host with a newer omp keeps it, an older one is updated", () => {
    expect(ompChangeFor("19.8.15", aged)).toEqual({ from: "19.8.15", to: "19.8.15" });
    expect(ompChangeFor("19.8.6", aged)).toEqual({ from: "19.8.6", to: "19.8.6" });
    expect(ompChangeFor("19.7.1", aged)).toMatchObject({ from: "19.7.1", to: "19.8.6" });
    expect(ompChangeFor("19.9.0-canary.1", aged)?.to).toBe("19.9.0-canary.1");
  });

  test("without a wanted release every host keeps its omp", () => {
    expect(ompChangeFor("19.7.1", null)).toEqual({ from: "19.7.1", to: "19.7.1" });
    expect(ompChangeFor(undefined, aged)).toBeUndefined();
  });

  test("--omp-version installs exactly that release, also an older one", () => {
    const wanted = { version: "19.8.14", exact: true };
    expect(ompChangeFor("19.7.1", wanted)?.to).toBe("19.8.14");
    expect(ompChangeFor("19.8.15", wanted)?.to).toBe("19.8.14");
    expect(["19.8.14", "v19.8.14", "latest", "19.8.14; ls"].map(isOmpVersion)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  test("a change names both versions and the release's age", () => {
    const change = { from: "19.7.1", to: "19.8.6", publishedAt: NOW - 8 * DAY };
    expect(describeOmpChange(change, NOW)).toBe("omp 19.7.1 → 19.8.6 (released 8 days ago)");
    expect(describeOmpChange({ ...change, publishedAt: NOW - DAY / 24 }, NOW)).toContain(
      "released 1 hour ago",
    );
    expect(describeOmpChange({ from: "1.0.0", to: "2.0.0" }, NOW)).toContain(
      "release date unknown",
    );
  });
});

test("only dated stable releases count; an answer without any is an error", () => {
  const entry = { tag_name: "v19.8.6", published_at: "2026-12-20T03:48:12Z" };
  const unusable = [
    { ...entry, tag_name: "v19.9.0", draft: true },
    { ...entry, tag_name: "v19.9.1", prerelease: true },
    { ...entry, tag_name: "v19.9.2-canary.1" },
    { ...entry, tag_name: "v19.9.3", published_at: null },
  ];
  expect(parseReleases([entry, ...unusable])).toEqual([
    { version: "19.8.6", publishedAt: Date.parse(entry.published_at) },
  ]);
  expect(() => parseReleases(unusable)).toThrow("no dated stable release");
  expect(() => parseReleases({ message: "API rate limit exceeded" })).toThrow("not a list");
});
