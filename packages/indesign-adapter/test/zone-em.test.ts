import { createHyphenator } from '@flatter/hyphenation';
import { defaultFlatterzone } from '@flatter/core';
import { describe, expect, it } from 'vitest';
import { autoZone, BAND_MAX_SHARE, ZONE_MAX_SHARE, zoneAndBand } from '../src/apply.ts';
import { bakeOnFake, FakeInDesign } from './fake-indesign.ts';

describe('rag depth from the column width (ADR-078)', () => {
  it('grows with the measure: W/6, W/7 in a narrow column, never Rauhsatz', () => {
    expect(zoneAndBand({ zoneAuto: true, zoneEm: 2, bandEm: 1 }, 300, 10)).toEqual({ flatterzone: 50, band: 10 });
    expect(zoneAndBand({ zoneAuto: true, zoneEm: 2, bandEm: 1 }, 600, 10).flatterzone).toBe(100);
    expect(zoneAndBand({ zoneAuto: true }, 210, 10, 30).flatterzone).toBeCloseTo(30);
    for (const m of [120, 300, 600]) expect(autoZone(m, 30)).toBeGreaterThanOrEqual(m / 10);
    // The band stays inside the zone.
    expect(zoneAndBand({ zoneAuto: true, bandEm: 10 }, 300, 10).band).toBeCloseTo(BAND_MAX_SHARE * 50);
    // Without the switch the em depth holds, as before.
    expect(zoneAndBand({ zoneEm: 2, bandEm: 1 }, 300, 10)).toEqual({ flatterzone: 20, band: 10 });
  });
});

describe('rag depth and line-end range in ems', () => {
  it('keeps a band given alone inside the zone the solver uses by default (2026-12-06)', () => {
    // 10 em at 10 pt = 100 pt, wider than the default zone of a 300 pt measure (60 pt): the solver would throw.
    expect(zoneAndBand({ bandEm: 10 }, 300, 10)).toEqual({ band: BAND_MAX_SHARE * defaultFlatterzone(300) });
    // A narrow column has a smaller default zone (W/7).
    expect(zoneAndBand({ bandEm: 10 }, 300, 10, 30).band).toBeCloseTo(BAND_MAX_SHARE * defaultFlatterzone(300, 30));
    // A band that fits is left as it is; the zone stays the solver's.
    expect(zoneAndBand({ bandEm: 2 }, 300, 10)).toEqual({ band: 20 });
    const de = createHyphenator({ language: 'de' });
    const safe = (w: string) => de.classify(w).filter((p) => p.quality === 'A' || p.quality === 'B').map((p) => p.index);
    const text = ['Ein guter Flattersatz entsteht nicht von selbst. Wer Texte linksbündig setzt, überlässt den rechten Rand scheinbar dem Zufall, doch gerade dieser Rand bestimmt, ob eine Seite ruhig oder unruhig wirkt.'];
    const r = bakeOnFake(new FakeInDesign(text, { measure: 240, accepts: safe }), { bandEm: 10 });
    expect(r.linesAsPlanned).toBe(r.linesPlanned);
  });

  it('turns ems into points with each paragraph\'s type size', () => {
    expect(zoneAndBand({ zoneEm: 5, bandEm: 2.5 }, 300, 10)).toEqual({ flatterzone: 50, band: 25 });
    expect(zoneAndBand({ zoneEm: 5, bandEm: 2.5 }, 300, 12)).toEqual({ flatterzone: 60, band: 30 });
  });

  it('keeps the zone inside a narrow line and the band inside the zone', () => {
    expect(zoneAndBand({ zoneEm: 10, bandEm: 2 }, 100, 10).flatterzone).toBeCloseTo(ZONE_MAX_SHARE * 100);
    expect(zoneAndBand({ zoneEm: 3, bandEm: 6 }, 300, 10).band).toBeCloseTo(BAND_MAX_SHARE * 30);
  });

  it('still reads settings stored as shares of the measure', () => {
    const r = zoneAndBand({ zoneShare: 0.2, bandShare: 0.5 }, 300, 10);
    expect(r.flatterzone).toBeCloseTo(60);
    expect(r.band).toBeCloseTo(30);
    expect(zoneAndBand({}, 300, 10)).toEqual({});
  });
});
