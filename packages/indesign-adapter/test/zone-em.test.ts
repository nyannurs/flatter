import { describe, expect, it } from 'vitest';
import { BAND_MAX_SHARE, ZONE_MAX_SHARE, zoneAndBand } from '../src/apply.ts';

describe('rag depth and line-end range in ems', () => {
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
