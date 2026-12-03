import { describe, expect, it } from 'vitest';
import { CHECK_EVERY_MS, checkDue, isNewer, parseVersion, tagFrom } from '../src/update.ts';

describe('update check', () => {
  it('reads release tags and build versions', () => {
    expect(parseVersion('v0.9.0')).toEqual([0, 9, 0]);
    expect(parseVersion('0.8.0-dev')).toEqual([0, 8, 0]);
    expect(parseVersion('latest')).toBeUndefined();
  });

  it('finds a newer release by number, not by text', () => {
    expect(isNewer('v0.9.0', '0.8.0')).toBe(true);
    expect(isNewer('v0.10.0', '0.9.0')).toBe(true);
    expect(isNewer('v1.0.0', '0.12.3')).toBe(true);
    expect(isNewer('v0.8.1', '0.8.0')).toBe(true);
    expect(isNewer('v0.8.0', '0.8.0')).toBe(false);
    expect(isNewer('v0.8.0', '0.8.0-dev')).toBe(false);
    expect(isNewer('v0.7.2', '0.8.0')).toBe(false);
    expect(isNewer('nonsense', '0.8.0')).toBe(false);
  });

  it('asks GitHub at most once a day', () => {
    const now = 1_000_000_000_000;
    expect(checkDue(undefined, now)).toBe(true);
    expect(checkDue({ checkedAt: now - 1000 }, now)).toBe(false);
    expect(checkDue({ checkedAt: now - CHECK_EVERY_MS }, now)).toBe(true);
    expect(checkDue({ checkedAt: now + 5000 }, now)).toBe(true);
  });

  it('takes the tag from GitHub\'s answer', () => {
    expect(tagFrom({ tag_name: 'v0.9.0', html_url: 'x' })).toBe('v0.9.0');
    expect(tagFrom({ message: 'API rate limit exceeded' })).toBeUndefined();
    expect(tagFrom(null)).toBeUndefined();
  });
});
