import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from './helpers.js';

describe('maps route', () => {
  let app: TestApp;
  beforeEach(() => {
    app = testApp();
  });
  afterEach(async () => {
    await app.cleanup();
  });

  it('returns 404 when no maps directory or file exists', async () => {
    const res = await app.inject({ method: 'GET', url: '/maps/world.pmtiles' });
    expect(res.statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/config' })).json().maps).toEqual({
      world: false,
      detail: false,
      terrain: false,
    });
  });

  it('rejects unlisted filenames and traversal', async () => {
    const mapsDir = path.join(app.ctx.storage.root, 'maps');
    mkdirSync(mapsDir, { recursive: true });
    writeFileSync(path.join(mapsDir, 'towns.json'), '[]');
    writeFileSync(path.join(mapsDir, 'other.pmtiles'), 'PMTiles');

    for (const url of [
      '/maps/..%2Fphoto-planet.db',
      '/maps/notes.txt',
      '/maps/towns.json',
      '/maps/other.pmtiles',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
    }
  });

  it('serves the three map files with HTTP range support, caching, and config flags', async () => {
    const mapsDir = path.join(app.ctx.storage.root, 'maps');
    mkdirSync(mapsDir, { recursive: true });
    const payload = Buffer.from('PMTiles0123456789abcdef');
    writeFileSync(path.join(mapsDir, 'world.pmtiles'), payload);
    writeFileSync(path.join(mapsDir, 'detail.pmtiles'), payload);

    const cfg = (await app.inject({ method: 'GET', url: '/api/config' })).json();
    expect(cfg.maps).toEqual({ world: true, detail: true, terrain: false });

    const full = await app.inject({ method: 'GET', url: '/maps/world.pmtiles' });
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['cache-control']).toBe('public, max-age=86400, must-revalidate');
    expect(full.headers['etag']).toBeTruthy();
    expect(full.rawPayload.equals(payload)).toBe(true);

    const notModified = await app.inject({
      method: 'GET',
      url: '/maps/world.pmtiles',
      headers: { 'if-none-match': String(full.headers['etag']) },
    });
    expect(notModified.statusCode).toBe(304);

    const range = await app.inject({
      method: 'GET',
      url: '/maps/detail.pmtiles',
      headers: { range: 'bytes=7-12', 'accept-encoding': 'gzip' },
    });
    expect(range.statusCode).toBe(206);
    expect(range.headers['content-range']).toBe(`bytes 7-12/${payload.length}`);
    expect(range.rawPayload.toString()).toBe('012345');

    writeFileSync(path.join(mapsDir, 'terrain.pmtiles'), payload);
    const terrain = await app.inject({ method: 'GET', url: '/maps/terrain.pmtiles' });
    expect(terrain.statusCode).toBe(200);
  });
});
