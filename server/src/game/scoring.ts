import type { GameMode, PlayerGuess } from './types.js';

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;
const YEAR_POINTS = [5000, 4000, 3000, 2000, 1000, 500] as const;

/** Great-circle distance in kilometres using the Haversine formula. */
export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_KM * c;
}

/** Place points: 5000 if distance <= 1 km, else round(5000 * exp(-10 * km / 2000)). */
export function scorePlace(distanceKm: number): number {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return 0;
  if (distanceKm <= 1) return 5000;
  return Math.round(5000 * Math.exp((-10 * distanceKm) / 2000));
}

/** Year points: [5000, 4000, 3000, 2000, 1000, 500][diff] ?? 0. */
export function scoreYear(guessYear: number, actualYear: number): number {
  const diff = Math.abs(Math.round(guessYear) - Math.round(actualYear));
  return YEAR_POINTS[diff] ?? 0;
}

/** Score a player's guess against the round's actual location and year. */
export function scoreRound(opts: {
  mode: GameMode;
  guess: PlayerGuess | null;
  actual: { lat: number | null; lon: number | null; year: number };
}): {
  distanceKm: number | null;
  yearDiff: number | null;
  placeScore: number;
  yearScore: number;
  roundScore: number;
} {
  const { mode, guess, actual } = opts;
  if (!guess) {
    return { distanceKm: null, yearDiff: null, placeScore: 0, yearScore: 0, roundScore: 0 };
  }

  const yearDiff = Math.abs(guess.year - actual.year);
  const yearScore = scoreYear(guess.year, actual.year);

  let distanceKm: number | null = null;
  let placeScore = 0;
  if (
    mode === 'geo_time' &&
    guess.lat !== null &&
    guess.lon !== null &&
    actual.lat !== null &&
    actual.lon !== null
  ) {
    distanceKm = haversineKm(guess.lat, guess.lon, actual.lat, actual.lon);
    placeScore = scorePlace(distanceKm);
  }

  return {
    distanceKm,
    yearDiff,
    placeScore,
    yearScore,
    roundScore: placeScore + yearScore,
  };
}

/** Extract a 4-digit calendar year in [1900, 2100] from an ISO/EXIF date string. */
export function parseTakenYear(takenAt: string | null): number | null {
  if (!takenAt) return null;
  const m = /^(\d{4})/.exec(takenAt.trim());
  if (!m) return null;
  const year = Number(m[1]);
  return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null;
}
