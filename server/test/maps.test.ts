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
    const res = await app.inject({ method: 'GET', url: '/maps/region.pmtiles' });
    expect(res.statusCode).toBe(404);
  });

  it('rejects invalid filenames and traversal', async () => {
    const res1 = await app.inject({ method: 'GET', url: '/maps/..%2Fphoto-planet.db' });
    expect(res1.statusCode).toBe(404);
    const res2 = await app.inject({ method: 'GET', url: '/maps/notes.txt' });
    expect(res2.statusCode).toBe(404);
  });

  it('serves a pmtiles file from DATA_DIR/maps with HTTP range support', async () => {
    const mapsDir = path.join(app.ctx.storage.root, 'maps');
    mkdirSync(mapsDir, { recursive: true });
    const payload = Buffer.from('PMTiles0123456789abcdef');
    writeFileSync(path.join(mapsDir, 'test.pmtiles'), payload);

    const full = await app.inject({ method: 'GET', url: '/maps/test.pmtiles' });
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.rawPayload.equals(payload)).toBe(true);

    const range = await app.inject({
      method: 'GET',
      url: '/maps/test.pmtiles',
      headers: { range: 'bytes=7-12', 'accept-encoding': 'gzip' },
    });
    expect(range.statusCode).toBe(206);
    expect(range.headers['content-range']).toBe(`bytes 7-12/${payload.length}`);
    expect(range.rawPayload.toString()).toBe('012345');

    writeFileSync(path.join(mapsDir, 'towns.json'), JSON.stringify([{ name: 'Paris', lat: 48.8566, lon: 2.3522 }]));
    const jsonRes = await app.inject({ method: 'GET', url: '/maps/towns.json' });
    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.headers['content-type']).toContain('application/json');
    expect(jsonRes.json()).toEqual([{ name: 'Paris', lat: 48.8566, lon: 2.3522 }]);
  });
});
