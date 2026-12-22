import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { drawDeck, drawReplacement } from '../src/game/deck.js';

let dir: string | undefined;
let db: DB | undefined;

afterEach(() => {
  db?.close();
  db = undefined;
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function setupDb(): DB {
  dir = mkdtempSync(path.join(tmpdir(), 'pp-deck-'));
  db = openDb(path.join(dir, 'test.db'));
  return db;
}

function seedItem(
  database: DB,
  overrides: Partial<{
    id: string;
    kind: 'photo' | 'video';
    lat: number | null;
    lon: number | null;
    taken_at: string | null;
    duration: number | null;
    status: 'processing' | 'ready' | 'failed';
    source_kind: 'upload' | 'nas';
    display_path: string | null;
    event_key: string | null;
    is_home: number;
    game_eligible: number;
  }> = {},
) {
  const id = overrides.id ?? `m_${Math.random().toString(16).slice(2, 10)}`;
  database
    .prepare(
      `INSERT INTO media (
        id, original_name, mime, kind, size, sha256, lat, lon, location_source,
        taken_at, uploaded_at, duration, status, original_path, display_path,
        source_kind, event_key, event_name, is_home, game_eligible, dedupe_pending
      ) VALUES (
        @id, @original_name, @mime, @kind, 100, @sha256, @lat, @lon, @location_source,
        @taken_at, '2026-01-01T00:00:00Z', @duration, @status, @original_path, @display_path,
        @source_kind, @event_key, @event_name, @is_home, @game_eligible, 0
      )`,
    )
    .run({
      id,
      original_name: `${id}.jpg`,
      mime: overrides.kind === 'video' ? 'video/mp4' : 'image/jpeg',
      kind: overrides.kind ?? 'photo',
      sha256: `sha_${id}`,
      lat: overrides.lat === undefined ? 48.85 : overrides.lat,
      lon: overrides.lon === undefined ? 2.35 : overrides.lon,
      location_source: overrides.lat === null ? null : 'manual',
      taken_at: overrides.taken_at === undefined ? '2015-06-15T12:00:00' : overrides.taken_at,
      duration: overrides.duration ?? null,
      status: overrides.status ?? 'ready',
      original_path: `originals/${id}.jpg`,
      display_path: overrides.display_path === undefined ? `derived/${id}/display.webp` : overrides.display_path,
      source_kind: overrides.source_kind ?? 'nas',
      event_key: overrides.event_key === undefined ? '2015/trip' : overrides.event_key,
      event_name: 'Trip',
      is_home: overrides.is_home ?? 0,
      game_eligible: overrides.game_eligible ?? 1,
    });
}

describe('game deck', () => {
  it('samples distinct event_key buckets first and excludes ineligible media', () => {
    const database = setupDb();
    // 5 distinct eligible events
    for (let e = 1; e <= 5; e++) {
      for (let i = 0; i < 4; i++) {
        seedItem(database, { id: `e${e}_${i}`, event_key: `2015/ev${e}` });
      }
    }
    // Ineligible rows that must never be drawn in geo_time
    seedItem(database, { id: 'not_ready', status: 'processing', event_key: '2015/bad1' });
    seedItem(database, { id: 'not_eligible', game_eligible: 0, event_key: '2015/bad2' });
    seedItem(database, { id: 'no_gps', lat: null, lon: null, event_key: '2015/bad3' });
    seedItem(database, { id: 'no_date', taken_at: null, event_key: '2015/bad4' });
    seedItem(database, { id: 'nas_no_display', source_kind: 'nas', display_path: null, event_key: '2015/bad5' });
    seedItem(database, { id: 'long_vid', kind: 'video', duration: 180, event_key: '2015/bad6' });

    const deck = drawDeck(database, { mode: 'geo_time', count: 5, includeVideos: true });
    expect(deck).toHaveLength(5);
    expect(new Set(deck.map((r) => r.event_key)).size).toBe(5);
    expect(deck.every((r) => !r.id.startsWith('bad') && r.status === 'ready' && r.game_eligible === 1)).toBe(true);
  });

  it('weights event buckets by sqrt(size)', () => {
    const database = setupDb();
    // Event A has 1 item (sqrt=1), Event B has 100 items (sqrt=10) -> P(B) = 10 / 11 ≈ 90.9%
    seedItem(database, { id: 'small_1', event_key: '2015/small' });
    for (let i = 0; i < 100; i++) {
      seedItem(database, { id: `big_${i}`, event_key: '2015/big' });
    }

    let bigFirst = 0;
    const trials = 110;
    for (let i = 0; i < trials; i++) {
      const pick = drawDeck(database, {
        mode: 'geo_time',
        count: 1,
        includeVideos: false,
        rng: () => i / trials,
      });
      if (pick[0]!.event_key === '2015/big') bigFirst++;
    }
    expect(bigFirst).toBe(100);
  });

  it('caps is_home = 1 to max 1 per 5 rounds in geo_time, but not in time_only', () => {
    const database = setupDb();
    for (let i = 0; i < 10; i++) {
      seedItem(database, { id: `home_${i}`, event_key: `2015/home_${i}`, is_home: 1 });
    }
    for (let i = 0; i < 4; i++) {
      seedItem(database, { id: `away_${i}`, event_key: `2015/away_${i}`, is_home: 0 });
    }

    const geoDeck = drawDeck(database, { mode: 'geo_time', count: 5, includeVideos: false });
    expect(geoDeck).toHaveLength(5);
    expect(geoDeck.filter((r) => r.is_home === 1)).toHaveLength(1);

    // time_only allows items without GPS too and does not cap is_home
    for (let i = 0; i < 5; i++) {
      seedItem(database, { id: `nogps_${i}`, lat: null, lon: null, event_key: `2016/nogps_${i}`, is_home: 1 });
    }
    const timeDeck = drawDeck(database, { mode: 'time_only', count: 5, includeVideos: false });
    expect(timeDeck).toHaveLength(5);
  });

  it('filters videos by includeVideos, duration <= 120s, and excludes upload videos', () => {
    const database = setupDb();
    seedItem(database, { id: 'p1', kind: 'photo', event_key: '2015/p1' });
    seedItem(database, { id: 'p_up', kind: 'photo', source_kind: 'upload', display_path: null, event_key: '2015/p2' });
    seedItem(database, { id: 'v_short', kind: 'video', duration: 45, event_key: '2015/v1' });
    seedItem(database, { id: 'v_long', kind: 'video', duration: 121, event_key: '2015/v2' });
    seedItem(database, { id: 'v_upload', kind: 'video', source_kind: 'upload', display_path: 'derived/v_upload/display.mp4', duration: 10, event_key: '2015/v3' });

    const photosOnly = drawDeck(database, { mode: 'geo_time', count: 5, includeVideos: false });
    expect(photosOnly.map((r) => r.id).sort()).toEqual(['p1', 'p_up']);

    const withVideos = drawDeck(database, { mode: 'geo_time', count: 5, includeVideos: true });
    expect(withVideos.map((r) => r.id).sort()).toEqual(['p1', 'p_up', 'v_short']);
  });

  it('respects excludeIds, falls back across buckets when few events exist, and draws replacements', () => {
    const database = setupDb();
    for (let i = 0; i < 5; i++) {
      seedItem(database, { id: `a_${i}`, event_key: '2015/only_one_event' });
    }
    const excluded = new Set(['a_0', 'a_1']);
    const deck = drawDeck(database, { mode: 'geo_time', count: 5, includeVideos: false, excludeIds: excluded });
    expect(deck.map((r) => r.id).sort()).toEqual(['a_2', 'a_3', 'a_4']);

    const used = new Set(['a_0', 'a_1', 'a_2', 'a_3']);
    const replacement = drawReplacement(database, {
      mode: 'geo_time',
      includeVideos: false,
      excludeIds: used,
      allowHome: true,
    });
    expect(replacement?.id).toBe('a_4');

    used.add('a_4');
    expect(
      drawReplacement(database, { mode: 'geo_time', includeVideos: false, excludeIds: used, allowHome: true }),
    ).toBeNull();
  });
});
