// Precision against two public word lists (2026-12-06). The full measurement runs locally over the whole Trennmuster
// list (487,912 words); this test pins a 5,000-word random sample of it (test/hyphenation/wortliste-sample.tsv, MIT)
// and the complete TUGboat exception log for US English (src/hyphenex-en-us.ts).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHyphenator } from '../src/index.ts';
import { HYPHENEX_EN_US } from '../src/hyphenex-en-us.ts';

interface Marked {
  word: string;
  allowed: Set<number>;
  misleading: Set<number>;
  songOnly: Set<number>;
  joints: Set<number>;
}

/** The word list's notation: letters, and between them a run of marks (see the .tsv header). */
function parseMarked(marked: string): Marked {
  const e: Marked = { word: '', allowed: new Set(), misleading: new Set(), songOnly: new Set(), joints: new Set() };
  let run = '';
  for (const ch of marked) {
    if (/\p{L}/u.test(ch)) {
      if (run && e.word.length) {
        const at = e.word.length;
        if (run.includes('·')) e.songOnly.add(at);
        else {
          e.allowed.add(at);
          if (/[-=<>]/.test(run) && run.includes('.')) e.misleading.add(at);
          if (/[=<>]/.test(run)) e.joints.add(at);
        }
      }
      run = '';
      e.word += ch;
    } else run += ch;
  }
  return e;
}

const MIN_BEFORE = 2;
const MIN_AFTER = 3;

describe('Trennmuster word list sample (de)', () => {
  const rows = readFileSync(resolve(import.meta.dirname, '../../../test/hyphenation/wortliste-sample.tsv'), 'utf8')
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [word, marked] = l.split('\t');
      const e = parseMarked(marked!);
      expect(e.word).toBe(word);
      return e;
    });
  const h = createHyphenator({ language: 'de' });

  it('offers no Safe point the list rejects', () => {
    const bad: string[] = [];
    let safe = 0;
    for (const e of rows) {
      if (e.word.length < 6) continue;
      for (const p of h.classify(e.word)) {
        if (p.quality !== 'A' && p.quality !== 'B') continue;
        safe++;
        if (e.misleading.has(p.index) || e.songOnly.has(p.index) || !e.allowed.has(p.index)) bad.push(`${e.word.slice(0, p.index)}|${e.word.slice(p.index)}`);
      }
    }
    expect(safe).toBeGreaterThan(10_000);
    expect(bad).toEqual([]);
  });

  it('covers most of the list as Safe and nearly all at least as Normal', () => {
    let listed = 0;
    let safe = 0;
    let any = 0;
    let wrongA = 0;
    for (const e of rows) {
      if (e.word.length < 6) continue;
      const points = h.classify(e.word);
      for (const k of e.allowed) {
        if (k < MIN_BEFORE || k > e.word.length - MIN_AFTER || e.misleading.has(k)) continue;
        listed++;
        const p = points.find((q) => q.index === k);
        if (p && (p.quality === 'A' || p.quality === 'B')) safe++;
        if (p && p.quality !== 'X') any++;
        if (p?.quality === 'A' && !e.joints.has(k)) wrongA++;
      }
    }
    expect(safe / listed).toBeGreaterThan(0.85);
    expect(any / listed).toBeGreaterThan(0.98);
    // Main joints the list has as a plain syllable boundary: preference only, kept small.
    expect(wrongA / listed).toBeLessThan(0.002);
  });
});

describe('TUGboat exception log (en-US)', () => {
  const h = createHyphenator({ language: 'en-US', minWordLength: 1 });
  it('offers only the listed points in every listed word', () => {
    const bad: string[] = [];
    for (const entry of HYPHENEX_EN_US) {
      const e = parseMarked(entry);
      for (const p of h.classify(e.word)) {
        if ((p.quality === 'A' || p.quality === 'B' || p.quality === 'C') && !e.allowed.has(p.index)) bad.push(`${e.word.slice(0, p.index)}|${e.word.slice(p.index)} (${p.quality})`);
      }
    }
    expect(bad).toEqual([]);
  });
});
