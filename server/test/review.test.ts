import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { Places } from '../src/geo/places.js';
import { extractEvents, importNas, type EventPlacesFile } from '../src/media/nas.js';
import { reviewServer } from '../src/media/review.js';
import { Storage } from '../src/storage.js';

describe('review page', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pp-review-'));
  const mediaRoot = path.join(root, 'media');
  const dataDir = path.join(root, 'data');
  const storage = new Storage(dataDir);
  const places = Places.load();
  const manifestPath = path.join(mediaRoot, 'manifest-images-2026-01-01.csv');
  const eventsFile = path.join(dataDir, 'event-places.json');
  let db: DB;
  let server: ReturnType<typeof reviewServer>;
  let base: string;
  let ids: string[];

  const runImport = () =>
    importNas({ mediaRoot, storage, db, manifestPath, eventPlacesPath: eventsFile, resume: true, places });
  const row = (id: string) => db.prepare('SELECT * FROM media WHERE id = ?').get(id) as Record<string, unknown>;
  const readEvents = () => JSON.parse(readFileSync(eventsFile, 'utf8')) as EventPlacesFile;
  const post = (url: string, body: unknown, type = 'application/json') =>
    fetch(base + url, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) });

  beforeAll(async () => {
    mkdirSync(path.join(mediaRoot, 'p'), { recursive: true });
    const lines = ['old_path,new_path,date_taken,date_source,kind,size,flag'];
    for (const [i, colour] of ['#336699', '#993333'].entries()) {
      await sharp({ create: { width: 64, height: 48, channels: 3, background: colour } })
        .jpeg()
        .toFile(path.join(mediaRoot, `p/${i}.jpg`));
      lines.push(`Root/2020/Qwzxv/${i}.jpg,p/${i}.jpg,2020-05-01,x,photo,0,`);
    }
    writeFileSync(manifestPath, lines.join('\n'));
    storage.init();
    await extractEvents({ manifestPath, outFile: eventsFile, places });
    db = openDb(storage.dbFile);
    await runImport();
    ids = (db.prepare('SELECT id FROM media ORDER BY original_path').all() as { id: string }[]).map((r) => r.id);
    writeFileSync(
      path.join(dataDir, 'prefilter.json'),
      JSON.stringify({ flagged: [{ id: ids[0], reason: 'document', score: 0.9 }] }),
    );
    server = reviewServer({ dataDir, host: '127.0.0.1', mediaRoot, places });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('serves the page, events with thumbnails and flagged items', async () => {
    expect(await (await fetch(base)).text()).toContain('Library review');
    const { events } = (await (await fetch(`${base}/api/events`)).json()) as {
      events: { count: number; thumbs: string[] }[];
    };
    expect(events).toMatchObject([{ count: 2, thumbs: expect.arrayContaining(ids) }]);
    const thumb = await fetch(`${base}/thumb/${ids[0]}`);
    expect(thumb.headers.get('content-type')).toBe('image/webp');
    expect(await (await fetch(`${base}/api/flagged`)).json()).toEqual({
      flagged: [{ id: ids[0], reason: 'document', score: 0.9, decision: null }],
    });
  });

  it('saves a place in the same file format, and --resume applies it', async () => {
    const before = readFileSync(eventsFile, 'utf8');
    const [lyon] = places.search('lyon, fr', 1);
    const eventKey = readEvents().events[0]!.eventKey;
    const res = await post('/api/event', { eventKey, action: 'place', isHome: true, place: lyon });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { command: string }).command).toContain('npm run import-nas -w server -- --resume');

    const text = readFileSync(eventsFile, 'utf8');
    const after = readEvents();
    expect(text).toBe(JSON.stringify(after, null, 2) + '\n');
    expect(Object.keys(after.events[0]!)).toEqual([...Object.keys((JSON.parse(before) as EventPlacesFile).events[0]!), 'confirmed']);
    expect(after.events[0]).toMatchObject({ city: 'Lyon', isHome: true, needsReview: false, matchStatus: 'matched' });
    expect(after.summary).toMatchObject({ matched: 1, needsReview: 0, totalFiles: 2 });

    await runImport();
    expect(row(ids[0]!)).toMatchObject({ place_city: 'Lyon', is_home: 1, location_source: 'manual' });
  });

  it('applies a place only while the owner confirms it', async () => {
    const eventKey = readEvents().events[0]!.eventKey;
    await post('/api/event', { eventKey, action: 'unknown', isHome: false });
    // lat/lon stay in the file as a suggestion
    expect(readEvents().events[0]).toMatchObject({ confirmed: false, gameEligible: true, city: 'Lyon' });
    await runImport();
    expect(row(ids[1]!)).toMatchObject({ lat: null, location_source: null, game_eligible: 1 });

    await post('/api/event', { eventKey, action: 'leave-out', isHome: false });
    await runImport();
    expect(row(ids[1]!)).toMatchObject({ lat: null, game_eligible: 0 });

    const [lyon] = places.search('lyon, fr', 1);
    await post('/api/event', { eventKey, action: 'place', isHome: false, place: lyon });
    await runImport();
    expect(row(ids[1]!)).toMatchObject({ place_city: 'Lyon', game_eligible: 1 });
    expect((await post('/api/event', { eventKey, action: 'place', isHome: false })).status).toBe(400);
  });

  it('keeps notes, and a place for single photos beats the event place', async () => {
    const eventKey = readEvents().events[0]!.eventKey;
    await post('/api/event', { eventKey, action: 'note', isHome: false, note: ' walking holiday ' });
    expect(readEvents().events[0]).toMatchObject({ note: 'walking holiday', confirmed: true });
    await post('/api/family', { note: 'home is near Lyon' });
    const [nimes] = places.search('nimes, fr', 1);
    expect((await post('/api/photos', { ids: [ids[1]], note: 'the bridge', place: nimes })).status).toBe(200);
    const data = (await (await fetch(`${base}/api/events`)).json()) as Record<string, unknown>;
    expect(data).toMatchObject({ family: 'home is near Lyon', photos: { [ids[1]!]: { note: 'the bridge' } } });
    await runImport();
    expect(row(ids[1]!)).toMatchObject({ place_city: nimes!.name, location_source: 'manual' });
    expect(row(ids[0]!).place_city).toBe('Lyon');
    expect((await post('/api/photos', { ids: ['nope'], note: 'x' })).status).toBe(404);
  });

  it('offers the model\'s place only when it is reasonably sure', async () => {
    const answer = { town: 'Lyon', country: 'France', lat: 45.7, lon: 4.8, findings: 'f', question: 'q' };
    writeFileSync(path.join(dataDir, 'suggestions.json'), JSON.stringify({ a: { ...answer, confidence: 'high' }, b: { ...answer, confidence: 'low' } }));
    const { suggestions } = (await (await fetch(`${base}/api/suggestions`)).json()) as { suggestions: Record<string, { place: unknown; question: string }> };
    expect(suggestions.a!.place).toMatchObject({ name: 'Lyon' });
    expect(suggestions.b).toMatchObject({ place: null, question: 'q' });
  });

  it('queues an event for the model', async () => {
    const eventKey = readEvents().events[0]!.eventKey;
    await post('/api/ask', { eventKey, message: 'near the sea?' });
    writeFileSync(path.join(dataDir, 'suggestions.json'), JSON.stringify({ [eventKey]: { reply: 'which sea?' } }));
    const { asked } = (await (await post('/api/ask', { eventKey, message: 'the med' })).json()) as { asked: number };
    const chat = [{ who: 'family', text: 'near the sea?' }, { who: 'ai', text: 'which sea?' }, { who: 'family', text: 'the med' }];
    expect(JSON.parse(readFileSync(path.join(dataDir, 'suggest-requests.json'), 'utf8'))).toEqual({ [eventKey]: { at: asked, chat } });
    expect((await post('/api/ask', { eventKey: 'nope' })).status).toBe(404);
  });

  it('serves the display file', async () => {
    expect((await fetch(`${base}/view/${ids[0]}`)).headers.get('content-type')).toMatch(/^image\//);
    expect((await fetch(`${base}/view/nope`)).status).toBe(404);
  });

  it('keeps an exclusion through --resume, including a reprocessed item, until restored', async () => {
    expect((await post('/api/decision', { id: ids[0], decision: 'exclude' })).status).toBe(200);
    expect(row(ids[0]!).game_eligible).toBe(0);

    expect(await runImport()).toMatchObject({ skippedExisting: 2, updatedMetadata: 0 });
    expect(row(ids[0]!).game_eligible).toBe(0);
    expect(row(ids[1]!).game_eligible).toBe(1);

    rmSync(storage.abs(row(ids[0]!).thumb_path as string));
    expect(await runImport()).toMatchObject({ imported: 1 });
    expect(row(ids[0]!).game_eligible).toBe(0);

    await post('/api/decision', { id: ids[0], decision: 'keep' });
    expect(row(ids[0]!).game_eligible).toBe(1);
    await runImport();
    expect(row(ids[0]!).game_eligible).toBe(1);
  });

  it('keeps items without a chosen person out of the game, while they stay in the library', async () => {
    const file = path.join(storage.root, 'game-people.json');
    writeFileSync(file, JSON.stringify({ ids: [ids[1]] }));
    try {
      await runImport();
      expect(row(ids[0]!)).toMatchObject({ game_eligible: 0, status: 'ready' });
      expect(row(ids[1]!).game_eligible).toBe(1);

      await post('/api/decision', { id: ids[0], decision: 'exclude' });
      await post('/api/decision', { id: ids[0], decision: 'keep' });
      expect(row(ids[0]!).game_eligible).toBe(0);
    } finally {
      rmSync(file);
    }
    await runImport();
    expect(row(ids[0]!).game_eligible).toBe(1);
  });

  it('refuses foreign hosts, non-JSON posts and unknown items', async () => {
    const status = await new Promise((done) =>
      request(`${base}/api/events`, { headers: { host: 'evil.example' } }, (res) => done(res.statusCode)).end(),
    );
    expect(status).toBe(403);
    expect((await post('/api/decision', { id: ids[1], decision: 'exclude' }, 'text/plain')).status).toBe(415);
    expect((await post('/api/decision', { id: 'nope', decision: 'exclude' })).status).toBe(404);
    expect(row(ids[1]!).game_eligible).toBe(1);
  });
});
