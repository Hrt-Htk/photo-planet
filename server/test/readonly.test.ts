import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { multipart, type TestApp } from './helpers.js';

let app: TestApp | undefined;
let sharedDir: string | undefined;

afterEach(async () => {
  await app?.cleanup();
  app = undefined;
  if (sharedDir) {
    rmSync(sharedDir, { recursive: true, force: true });
    sharedDir = undefined;
  }
});

function readOnlyApp(overrides: Parameters<typeof buildApp>[0] = {}): TestApp {
  const dataDir = overrides?.dataDir ?? mkdtempSync(path.join(tmpdir(), 'photo-planet-ro-'));
  const built = buildApp({ dataDir, appPassword: undefined, webDist: path.join(dataDir, 'no-web'), readOnlyMode: true, ...overrides });
  return Object.assign(built, {
    cleanup: async () => {
      await built.close();
      if (!overrides?.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  });
}

describe('READ_ONLY_MODE', () => {
  it('exposes readOnly in /api/config (false by default, true when enabled)', async () => {
    sharedDir = mkdtempSync(path.join(tmpdir(), 'photo-planet-ro-'));
    const rw = buildApp({ dataDir: sharedDir, webDist: path.join(sharedDir, 'no-web'), readOnlyMode: false });
    expect((await rw.inject({ method: 'GET', url: '/api/config' })).json().readOnly).toBe(false);
    await rw.close();

    app = readOnlyApp({ dataDir: sharedDir });
    expect((await app.inject({ method: 'GET', url: '/api/config' })).json().readOnly).toBe(true);
  });

  it('allows read endpoints and blocks every write route with 403', async () => {
    sharedDir = mkdtempSync(path.join(tmpdir(), 'photo-planet-ro-'));
    const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: { r: 200, g: 40, b: 40 } } })
      .png()
      .toBuffer();

    // Seed one item while writable.
    const rw = buildApp({ dataDir: sharedDir, webDist: path.join(sharedDir, 'no-web'), readOnlyMode: false });
    const seed = await rw.inject({ method: 'POST', url: '/api/media', ...multipart([{ name: 'a.png', data: png, type: 'image/png' }]) });
    expect(seed.statusCode).toBe(201);
    const id = seed.json().results[0].item.id as string;
    await rw.close();

    app = readOnlyApp({ dataDir: sharedDir });

    // Reads stay open.
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/media' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/media/${id}` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/places?q=osaka' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/media/${id}/original` })).statusCode).toBe(200);

    // Every mutation returns 403.
    const upload = await app.inject({
      method: 'POST',
      url: '/api/media',
      ...multipart([{ name: 'b.png', data: png, type: 'image/png' }]),
    });
    expect(upload.statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/media/${id}`, payload: { lat: 10, lon: 20 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/api/media', payload: { ids: [id], lat: 10, lon: 20 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/media/${id}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/media', payload: { ids: [id] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/merges/undo', payload: { ids: [1] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/other', payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `/api/media/${id}`, payload: {} })).statusCode).toBe(403);

    // Seeded item is untouched.
    expect(app.ctx.repo.list()).toHaveLength(1);
    expect(app.ctx.repo.get(id)?.lat).toBeNull();
  });

  it('still permits login and logout when READ_ONLY_MODE=true', async () => {
    app = readOnlyApp({ appPassword: 'secret', sessionSecret: 's'.repeat(32) });

    // Unauthenticated still gets 401 first.
    expect((await app.inject({ method: 'POST', url: '/api/media' })).statusCode).toBe(401);

    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'secret' } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;

    expect((await app.inject({ method: 'GET', url: '/api/media', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/api/media/missing', headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/login', headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/api/logout', headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } })).statusCode).toBe(200);
  });
});
