import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { relatedIds } from '../src/media/people.js';

const dir = mkdtempSync(path.join(tmpdir(), 'people-'));
let db: DB;

beforeAll(() => {
  db = openDb(path.join(dir, 'test.db'));
  const insert = db.prepare(`
    INSERT INTO media (id, original_name, mime, kind, size, sha256, uploaded_at, original_path, lat, lon, event_key, place_city, place_country, is_home)
    VALUES (?, 'x', 'image/jpeg', 'photo', 1, 'x', '2020-01-01', 'x', ?, 1, ?, ?, 'France', ?)`);
  insert.run('chosen', 45, 'trip', 'Nantes', 0);
  insert.run('same-event', 45, 'trip', 'Rennes', 0);
  insert.run('same-town', 45, 'other', 'Nantes', 0);
  insert.run('elsewhere', 45, 'other', 'Lyon', 0);
  insert.run('no-place', null, 'trip', null, 0);
  insert.run('chosen-home', 45, 'house', 'Dijon', 1);
  insert.run('home', 45, 'house', 'Dijon', 1);
  insert.run('home-town', 45, 'fair', 'Dijon', 0);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('adds items of the same event or town, except in home towns', () => {
  expect(relatedIds(db, new Set(['chosen', 'chosen-home'])).sort()).toEqual(['same-event', 'same-town']);
});
