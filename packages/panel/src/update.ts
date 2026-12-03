/**
 * "New version available" (ADR-050): the panel asks GitHub once a day for the latest release and shows a quiet line
 * when it is newer than this build. Nothing is sent but the request itself; nothing is downloaded or installed.
 */

/** The GitHub page with the README's download button. */
export const RELEASES_PAGE = 'https://github.com/nyannurs/flatter';
export const LATEST_RELEASE_API = 'https://api.github.com/repos/nyannurs/flatter/releases/latest';
/** Asked at most this often; the answer is kept in between. */
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

/** "v0.9.0", "0.9.0-dev" → [0, 9, 0]; undefined for anything else. */
export function parseVersion(v: string): number[] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Whether the release tag names a version newer than the running one. */
export function isNewer(latestTag: string, current: string): boolean {
  const a = parseVersion(latestTag);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export interface UpdateCache {
  /** When GitHub was last asked (ms since 1970). */
  checkedAt: number;
  /** The latest release's tag then, e.g. "v0.9.0". */
  latest?: string;
}

/** Whether to ask GitHub again: a day after the last answer, or at once without one (also when the clock went back). */
export function checkDue(cache: UpdateCache | undefined, now: number): boolean {
  return !cache || now - cache.checkedAt >= CHECK_EVERY_MS || now < cache.checkedAt;
}

/** The release tag from GitHub's answer to LATEST_RELEASE_API, or undefined. */
export function tagFrom(body: unknown): string | undefined {
  const tag = (body as { tag_name?: unknown } | null)?.tag_name;
  return typeof tag === 'string' && parseVersion(tag) ? tag : undefined;
}
