/**
 * Property tests over real words: the three golden corpora and the reference texts in test/fixtures/texts, classified
 * in every language. Invariants that no list entry, lexicon change or rule may break (plan §5.3, §5.5).
 */
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHyphenator, type Hyphenator, type HyphenLanguage } from '../src/index.ts';
import { readCorpus } from './corpus.ts';

const RUNS = 300;

function fixtureWords(name: string): string[] {
  const text = readFileSync(resolve(import.meta.dirname, `../../../test/fixtures/texts/${name}.txt`), 'utf8');
  return text.split(/[^\p{L}]+/u).filter((w) => w.length > 0);
}

const unique = (words: string[]) => [...new Set(words)];
const WORDS: Record<HyphenLanguage, string[]> = {
  de: unique([...readCorpus('de').map((e) => e.word), ...fixtureWords('de')]),
  'de-CH': unique([...readCorpus('de').map((e) => e.word), ...fixtureWords('de')]),
  'en-US': unique([...readCorpus('en-US').map((e) => e.word), ...fixtureWords('en')]),
  'en-GB': unique([...readCorpus('en-GB').map((e) => e.word), ...fixtureWords('en')]),
};
const LANGUAGES = Object.keys(WORDS) as HyphenLanguage[];
const cached: Record<HyphenLanguage, Hyphenator> = Object.fromEntries(LANGUAGES.map((l) => [l, createHyphenator({ language: l })])) as never;

const usable = (h: Hyphenator, w: string) => h.classify(w).filter((p) => p.quality !== 'X');
const safePoints = (h: Hyphenator, w: string) => h.classify(w).filter((p) => p.quality === 'A' || p.quality === 'B').map((p) => p.index);
const shape = (h: Hyphenator, w: string, extra?: number[]) => h.classify(w, extra).map((p) => [p.index, p.quality, p.joint]);

for (const lang of LANGUAGES) {
  const h = cached[lang];
  const word = fc.constantFrom(...WORDS[lang]);

  describe(`hyphenation invariants ${lang} (${WORDS[lang].length} words)`, () => {
    it('keeps the length rules: 2 letters before, 3 after, none in words under 6 letters', () => {
      fc.assert(
        fc.property(word, (w) => {
          for (const p of usable(h, w)) {
            expect(p.index, `${w} at ${p.index}`).toBeGreaterThanOrEqual(2);
            expect(w.length - p.index, `${w} at ${p.index}`).toBeGreaterThanOrEqual(3);
          }
          if (w.length < 6) expect(usable(h, w), w).toEqual([]);
        }),
        { numRuns: RUNS },
      );
    });

    if (lang.startsWith('de')) {
      it('never divides ck or ch', () => {
        fc.assert(
          fc.property(word, (w) => {
            for (const p of usable(h, w)) expect(w.slice(p.index - 1, p.index + 1).toLowerCase(), `${w} at ${p.index}`).not.toMatch(/^c[kh]$/);
          }),
          { numRuns: RUNS },
        );
      });

      it('classifies the capitalised and the lower-case form alike', () => {
        fc.assert(
          fc.property(word, (w) => {
            const upper = w[0]!.toUpperCase() + w.slice(1);
            const lower = w[0]!.toLowerCase() + w.slice(1);
            if (upper.length !== w.length || lower.length !== w.length) return; // ß, İ: a different word
            expect(shape(h, lower)).toEqual(shape(h, upper));
          }),
          { numRuns: RUNS },
        );
      });
    }

    it('returns every extra point and leaves the A/B set unchanged', () => {
      fc.assert(
        fc.property(word, (w) => {
          const every = [...Array(w.length).keys()].slice(1);
          const withExtra = h.classify(w, every);
          expect(withExtra.map((p) => p.index)).toEqual(every);
          expect(withExtra.filter((p) => p.quality === 'A' || p.quality === 'B').map((p) => p.index)).toEqual(safePoints(h, w));
          const own = new Map(h.classify(w).map((p) => [p.index, p.quality]));
          for (const p of withExtra) if (own.has(p.index)) expect(p.quality).toBe(own.get(p.index));
        }),
        { numRuns: RUNS },
      );
    });

    it('returns indices sorted and unique', () => {
      fc.assert(
        fc.property(word, fc.array(fc.integer({ min: -2, max: 30 }), { maxLength: 6 }), (w, extra) => {
          for (const pts of [h.classify(w), h.classify(w, extra)]) {
            const idx = pts.map((p) => p.index);
            expect(idx).toEqual([...new Set(idx)].sort((a, b) => a - b));
            for (const i of idx) expect(Number.isInteger(i) && i > 0 && i < w.length, `${w} at ${i}`).toBe(true);
          }
        }),
        { numRuns: RUNS },
      );
    });

    it('gives a fresh hyphenator the same answer as the cached one', () => {
      fc.assert(
        fc.property(word, (w) => {
          const fresh = createHyphenator({ language: lang });
          expect(fresh.classify(w)).toEqual(h.classify(w));
        }),
        { numRuns: 60 },
      );
    });
  });
}
