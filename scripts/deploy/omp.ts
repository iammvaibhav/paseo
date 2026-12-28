// Which omp release a deploy installs on each host.
//
// A deploy takes the newest stable release that has been out for at least a
// week, the cooldown pnpm and uv have on every host. It never downgrades: a
// host with a newer omp keeps it until a newer release is old enough. Only
// --omp-version installs a release regardless of its age.

const DAY_MS = 86_400_000;
export const OMP_MIN_AGE_DAYS = 7;

const RELEASES_URL = "https://api.github.com/repos/can1357/oh-my-pi/releases?per_page=100";
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;

export interface OmpRelease {
  version: string;
  publishedAt: number;
}

/** The release a run installs where omp is older, or everywhere when `exact`. */
export interface WantedOmp {
  version: string;
  exact: boolean;
  /** Missing when --omp-version was given and the release dates could not be read. */
  publishedAt?: number;
}

export interface OmpChange {
  from: string;
  to: string;
  publishedAt?: number;
}

export function isOmpVersion(version: string): boolean {
  return STABLE_VERSION.test(version);
}

function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split(/[-+]/)[0].split(".").map(Number));
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

/** Stable releases in an answer of GitHub's releases API. */
export function parseReleases(body: unknown): OmpRelease[] {
  if (!Array.isArray(body)) throw new Error("GitHub's answer is not a list of releases");
  const releases = (body as Record<string, unknown>[]).flatMap((entry) => {
    const version = String(entry.tag_name).replace(/^v/, "");
    const publishedAt = Date.parse(String(entry.published_at));
    const stable = !entry.draft && !entry.prerelease && isOmpVersion(version);
    return stable && !Number.isNaN(publishedAt) ? [{ version, publishedAt }] : [];
  });
  if (releases.length === 0) throw new Error("GitHub listed no dated stable release");
  return releases;
}

export async function fetchReleases(token: string | undefined): Promise<OmpRelease[]> {
  const response = await fetch(RELEASES_URL, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return parseReleases(await response.json());
}

/** The highest version that is old enough; null when none is. */
export function newestAgedRelease(releases: OmpRelease[], now: number): WantedOmp | null {
  const aged = releases
    .filter(({ publishedAt }) => now - publishedAt >= OMP_MIN_AGE_DAYS * DAY_MS)
    .sort((a, b) => compareVersions(b.version, a.version));
  return aged.length > 0 ? { ...aged[0], exact: false } : null;
}

/** What `current` becomes; nothing for a host without omp. */
export function ompChangeFor(
  current: string | undefined,
  wanted: WantedOmp | null,
): OmpChange | undefined {
  if (!current) return undefined;
  if (!wanted || (!wanted.exact && compareVersions(wanted.version, current) <= 0)) {
    return { from: current, to: current };
  }
  return { from: current, to: wanted.version, publishedAt: wanted.publishedAt };
}

export function describeAge(publishedAt: number | undefined, now: number): string {
  if (publishedAt === undefined) return "release date unknown";
  const hours = Math.floor((now - publishedAt) / 3_600_000);
  const [count, unit] = hours < 48 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `released ${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

export function describeOmpChange(change: OmpChange, now: number): string {
  return `omp ${change.from} → ${change.to} (${describeAge(change.publishedAt, now)})`;
}
