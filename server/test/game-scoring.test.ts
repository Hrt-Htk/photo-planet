import { describe, expect, it } from 'vitest';
import { haversineKm, parseTakenYear, scorePlace, scoreRound, scoreYear } from '../src/game/scoring.js';

describe('game scoring', () => {
  it('computes Haversine distances accurately', () => {
    expect(haversineKm(48.8566, 2.3522, 48.8566, 2.3522)).toBe(0);
    // Paris to London is ~343.6 km
    const parisLondon = haversineKm(48.8566, 2.3522, 51.5074, -0.1278);
    expect(parisLondon).toBeGreaterThan(340);
    expect(parisLondon).toBeLessThan(348);
    // 0.5 km offset north (~0.0045 deg lat)
    const halfKm = haversineKm(48.8566, 2.3522, 48.8611, 2.3522);
    expect(halfKm).toBeGreaterThan(0.45);
    expect(halfKm).toBeLessThan(0.55);
  });

  it('scores place points with <= 1 km full score and exponential decay', () => {
    expect(scorePlace(0)).toBe(5000);
    expect(scorePlace(0.9)).toBe(5000);
    expect(scorePlace(1)).toBe(5000);
    expect(scorePlace(1.01)).toBe(Math.round(5000 * Math.exp((-10 * 1.01) / 2000)));
    expect(scorePlace(200)).toBe(Math.round(5000 * Math.exp(-1))); // 1839
    expect(scorePlace(2000)).toBe(Math.round(5000 * Math.exp(-10))); // 0
  });

  it('scores year points according to the stepped table', () => {
    expect(scoreYear(2015, 2015)).toBe(5000);
    expect(scoreYear(2014, 2015)).toBe(4000);
    expect(scoreYear(2017, 2015)).toBe(3000);
    expect(scoreYear(2012, 2015)).toBe(2000);
    expect(scoreYear(2019, 2015)).toBe(1000);
    expect(scoreYear(2010, 2015)).toBe(500);
    expect(scoreYear(2009, 2015)).toBe(0);
    expect(scoreYear(2025, 2015)).toBe(0);
  });

  it('scores a round in geo_time and time_only modes', () => {
    const geo = scoreRound({
      mode: 'geo_time',
      guess: { lat: 48.8566, lon: 2.3522, year: 2014 },
      actual: { lat: 48.8566, lon: 2.3522, year: 2015 },
    });
    expect(geo.distanceKm).toBe(0);
    expect(geo.yearDiff).toBe(1);
    expect(geo.placeScore).toBe(5000);
    expect(geo.yearScore).toBe(4000);
    expect(geo.roundScore).toBe(9000);

    const timeOnly = scoreRound({
      mode: 'time_only',
      guess: { lat: null, lon: null, year: 2015 },
      actual: { lat: 48.8566, lon: 2.3522, year: 2015 },
    });
    expect(timeOnly.distanceKm).toBeNull();
    expect(timeOnly.yearDiff).toBe(0);
    expect(timeOnly.placeScore).toBe(0);
    expect(timeOnly.yearScore).toBe(5000);
    expect(timeOnly.roundScore).toBe(5000);

    const missed = scoreRound({
      mode: 'geo_time',
      guess: null,
      actual: { lat: 48.8566, lon: 2.3522, year: 2015 },
    });
    expect(missed).toEqual({ distanceKm: null, yearDiff: null, placeScore: 0, yearScore: 0, roundScore: 0 });
  });

  it('parses taken_at years safely', () => {
    expect(parseTakenYear('2015-07-14T12:00:00+02:00')).toBe(2015);
    expect(parseTakenYear('2008-01-02')).toBe(2008);
    expect(parseTakenYear('0000-00-00')).toBeNull();
    expect(parseTakenYear(null)).toBeNull();
    expect(parseTakenYear('not-a-date')).toBeNull();
  });
});
