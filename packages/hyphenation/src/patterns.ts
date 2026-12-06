/**
 * Liang/TeX hyphenation patterns via the `hyphen` package (ISC).
 * Pattern licences (checked 2026-10-16):
 * de-1996 MIT (generated from the wortliste project), en-gb MIT, en-us
 * permissive notice (G. D. C. Kuiken). Keep the notices when bundling.
 */
import createHyphenator from 'hyphen/hyphen.js';
import dePatterns from 'hyphen/patterns/de-1996.js';
import enGbPatterns from 'hyphen/patterns/en-gb.js';
import enUsPatterns from 'hyphen/patterns/en-us.js';
import type { HyphenationSource } from './types.ts';

// Use the synchronous core directly. The package's per-language entry points also build an
// async hyphenator at load time, which throws in InDesign's UXP runtime (no global object).
const de = { hyphenateSync: createHyphenator(dePatterns) };
const enGb = { hyphenateSync: createHyphenator(enGbPatterns) };
const enUs = { hyphenateSync: createHyphenator(enUsPatterns) };

/** Distinct words whose pattern points are kept (a few MB at most). */
const PATTERN_CACHE_MAX = 50_000;

function source(name: string, engine: { hyphenateSync(t: string, o?: { minWordLength?: number }): string }): HyphenationSource {
  const cache = new Map<string, number[]>();
  return {
    name,
    points(word) {
      // The engine lower-cases internally, so "Haus" and "haus" share one entry. Keep the original when lower-casing
      // changes the length (\u0130 \u2192 i\u0307), or the indices would move.
      const lower = word.toLowerCase();
      const key = lower.length === word.length ? lower : word;
      let pts = cache.get(key);
      if (!pts) {
        pts = [];
        let index = 0;
        for (const ch of engine.hyphenateSync(key, { minWordLength: 1 })) {
          if (ch === '\u00ad') pts.push(index);
          else index += ch.length;
        }
        // Bounded by the vocabulary seen since the panel loaded (memory review 2026-12-06): start over past this.
        if (cache.size >= PATTERN_CACHE_MAX) cache.clear();
        cache.set(key, pts);
      }
      return pts;
    },
  };
}

export const germanPatterns = source('TeX patterns de-1996', de);
export const usPatterns = source('TeX patterns en-US', enUs);
export const gbPatterns = source('TeX patterns en-GB', enGb);
