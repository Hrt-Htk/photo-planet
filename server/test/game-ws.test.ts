import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import exifr from 'exifr';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PLAYER_COLORS, type ServerMessage } from '../src/game/types.js';
import { testApp, type TestApp } from './helpers.js';

interface TestClient {
  ws: WebSocket;
  messages: ServerMessage[];
  next<T extends ServerMessage['type']>(type: T, timeoutMs?: number): Promise<Extract<ServerMessage, { type: T }>>;
  send(msg: Record<string, unknown>): void;
  close(): Promise<void>;
}

const clients: TestClient[] = [];
let app: TestApp | undefined;

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await app?.cleanup();
  app = undefined;
});

async function startServer(overrides: Parameters<typeof testApp>[0] = {}): Promise<{ app: TestApp; baseUrl: string; wsUrl: string }> {
  app = testApp(overrides);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const wsUrl = address.replace(/^http/, 'ws') + '/api/game/ws';
  return { app, baseUrl: address, wsUrl };
}

async function connectWs(wsUrl: string, headers?: Record<string, string>): Promise<TestClient> {
  const ws = new WebSocket(wsUrl, headers ? { headers } : undefined);
  const messages: ServerMessage[] = [];
  const waiters: Array<{
    type: ServerMessage['type'];
    resolve: (msg: ServerMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as ServerMessage;
    const idx = waiters.findIndex((w) => w.type === parsed.type);
    if (idx !== -1) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w!.timer);
      w!.resolve(parsed);
      return;
    }
    messages.push(parsed);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  const client: TestClient = {
    ws,
    messages,
    next<T extends ServerMessage['type']>(type: T, timeoutMs = 4000) {
      const existingIdx = messages.findIndex((m) => m.type === type);
      if (existingIdx !== -1) {
        return Promise.resolve(messages.splice(existingIdx, 1)[0] as Extract<ServerMessage, { type: T }>);
      }
      return new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.timer === timer);
          if (i !== -1) waiters.splice(i, 1);
          reject(new Error(`timed out waiting for WS message ${type}; buffered=${messages.map((m) => m.type).join(',')}`));
        }, timeoutMs);
        waiters.push({
          type,
          resolve: resolve as (m: ServerMessage) => void,
          reject,
          timer,
        });
      });
    },
    send(msg) {
      ws.send(JSON.stringify(msg));
    },
    close() {
      if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
  clients.push(client);
  return client;
}

async function seedSyntheticNasItems(application: TestApp, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `syn_${i}`;
    ids.push(id);
    const derivedRel = application.ctx.storage.derivedRel(id, 'display.webp');
    const derivedAbs = application.ctx.storage.abs(derivedRel);
    mkdirSync(path.dirname(derivedAbs), { recursive: true });
    const img = await sharp({
      create: { width: 16, height: 12, channels: 3, background: { r: 30 + i * 20, g: 100, b: 180 } },
    })
      .webp()
      .toBuffer();
    writeFileSync(derivedAbs, img);

    application.ctx.repo.upsertNas({
      id,
      original_name: `SECRET_NAME_${i}.jpg`,
      mime: 'image/jpeg',
      kind: 'photo',
      size: img.length,
      sha256: `sha_${id}`,
      lat: 48.85 + i * 0.5,
      lon: 2.35 + i * 0.5,
      location_source: 'manual',
      taken_at: `201${i % 9}-07-14T12:00:00`,
      taken_subsec: null,
      uploaded_at: '2026-01-01T00:00:00Z',
      width: 16,
      height: 12,
      duration: null,
      status: 'ready',
      error: null,
      original_path: `secret-folder/201${i % 9}-trip/SECRET_NAME_${i}.jpg`,
      thumb_path: derivedRel,
      display_path: derivedRel,
      event_name: `Secret Event ${i}`,
      event_key: `201${i % 9}/secret_${i}`,
      place_city: `City${i}`,
      place_country: 'France',
      place_region: null,
      is_home: 0,
      game_eligible: 1,
      camera_model: `SecretCam ${i}`,
    });
  }
  return ids;
}

describe('game WebSocket and API integration', () => {
  it('supports two players, simultaneous submit, resubmit rejection, and persists game_scores', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Alice', color: PLAYER_COLORS[0] });
    const j1 = await p1.next('joined');
    expect(j1.reconnected).toBe(false);
    expect(j1.waitingNextRound).toBe(false);
    await p1.next('room_state');

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'Bob', color: PLAYER_COLORS[1] });
    await p2.next('joined');
    await p2.next('room_state');
    await p1.next('room_state');

    const lobbyRes = await fetch(`${baseUrl}/api/game/lobby`);
    expect(lobbyRes.status).toBe(200);
    expect(await lobbyRes.json()).toEqual({
      open: true,
      phase: 'lobby',
      playerCount: 2,
      connectedCount: 2,
    });

    // Solo room is completely isolated from multi lobby.
    const solo = await connectWs(wsUrl);
    solo.send({ type: 'join', room: 'solo', name: 'Solo', color: PLAYER_COLORS[0] });
    const jSolo = await solo.next('joined');
    expect(jSolo.roomType).toBe('solo');
    expect(jSolo.roomId).not.toBe('multi');
    await solo.next('room_state');
    await solo.close();

    // Start 2-round game.
    p1.send({ type: 'start_game', mode: 'geo_time', rounds: 2, includeVideos: false });
    const r1p1 = await p1.next('round_start');
    const r1p2 = await p2.next('round_start');
    expect(r1p1.round).toBe(1);
    expect(r1p1.totalRounds).toBe(2);
    expect(r1p1.mediaUrl).toBe(r1p2.mediaUrl);

    // Simultaneous submit.
    p1.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2010 });
    // Resubmit rejected on p1 (even before or after reveal; try immediately before p2 submits too).
    p1.send({ type: 'submit_guess', lat: 0, lon: 0, year: 2000 });
    const err = await p1.next('error');
    expect(err.code).toBe('ALREADY_SUBMITTED');

    p2.send({ type: 'submit_guess', lat: 45.0, lon: 5.0, year: 2019 });

    const rev1p1 = await p1.next('round_reveal');
    const rev1p2 = await p2.next('round_reveal');
    expect(rev1p1.round).toBe(1);
    expect(rev1p1.results).toHaveLength(2);
    expect(rev1p2.answer.placeName).toContain('France');

    // Both ready -> advances to round 2.
    p1.send({ type: 'ready' });
    p2.send({ type: 'ready' });

    const r2p1 = await p1.next('round_start');
    const r2p2 = await p2.next('round_start');
    expect(r2p1.round).toBe(2);
    expect(r2p1.mediaUrl).not.toBe(r1p1.mediaUrl);

    // Simultaneous submit in round 2.
    await Promise.all([
      Promise.resolve(p1.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2011 })),
      Promise.resolve(p2.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2011 })),
    ]);
    await p1.next('round_reveal');
    await p2.next('round_reveal');

    p1.send({ type: 'ready' });
    p2.send({ type: 'ready' });

    const over1 = await p1.next('game_over');
    const over2 = await p2.next('game_over');
    expect(over1.rounds).toBe(2);
    expect(over1.standings).toHaveLength(2);
    expect(over1).toEqual(over2);

    const scoresRes = await fetch(`${baseUrl}/api/game/scores?mode=geo_time`);
    expect(scoresRes.status).toBe(200);
    const { scores } = (await scoresRes.json()) as { scores: Array<{ playerName: string; totalScore: number; rounds: number }> };
    expect(scores).toHaveLength(2);
    expect(scores.map((s) => s.playerName).sort()).toEqual(['Alice', 'Bob']);
    expect(scores.every((s) => s.rounds === 2)).toBe(true);
  });

  it('handles reconnect with playerToken, host transfer, and ready-to-advance with a disconnect', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Host1', color: PLAYER_COLORS[0] });
    const j1 = await p1.next('joined');
    await p1.next('room_state');

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'Player2', color: PLAYER_COLORS[1] });
    const j2 = await p2.next('joined');
    await p2.next('room_state');

    const p3 = await connectWs(wsUrl);
    p3.send({ type: 'join', room: 'multi', name: 'Player3', color: PLAYER_COLORS[2] });
    await p3.next('joined');
    await p3.next('room_state');

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    await p1.next('round_start');
    await p2.next('round_start');
    await p3.next('round_start');

    // p2 submits then disconnects mid-guessing; p1 (host) disconnects -> host transfers to p3!
    p2.send({ type: 'submit_guess', year: 2015 });
    await p2.close();
    await p1.close();

    // p3 should receive room_state where p3 is now hostId.
    let stateForP3 = await p3.next('room_state');
    while (stateForP3.hostId !== stateForP3.players.find((p) => p.name === 'Player3')?.id) {
      stateForP3 = await p3.next('room_state');
    }
    expect(stateForP3.hostId).toBe(stateForP3.players.find((p) => p.name === 'Player3')?.id);

    // p3 submits -> since p1 & p2 are disconnected, p3 is the only connected player so reveal triggers!
    p3.send({ type: 'submit_guess', year: 2015 });
    await p3.next('round_reveal');

    // p2 reconnects during reveal with playerToken and gets full catchup (joined, room_state, round_reveal).
    const p2Re = await connectWs(wsUrl);
    p2Re.send({ type: 'join', room: 'multi', playerToken: j2.playerToken });
    const j2Re = await p2Re.next('joined');
    expect(j2Re.reconnected).toBe(true);
    expect(j2Re.playerId).toBe(j2.playerId);
    await p2Re.next('room_state');
    const revCatchup = await p2Re.next('round_reveal');
    expect(revCatchup.round).toBe(1);

    // p1 also reconnects during reveal (missed guessing round 1, still keeps slot).
    const p1Re = await connectWs(wsUrl);
    p1Re.send({ type: 'join', room: 'multi', playerToken: j1.playerToken });
    expect((await p1Re.next('joined')).reconnected).toBe(true);
    await p1Re.next('round_reveal');

    // Ready-to-advance with a disconnect: p3 and p2Re press ready, p1Re has NOT pressed ready yet, then p1Re disconnects!
    p3.send({ type: 'ready' });
    p2Re.send({ type: 'ready' });
    await p1Re.close();

    // Disconnecting p1Re immediately unblocks advance to round 2!
    const r2p3 = await p3.next('round_start');
    const r2p2 = await p2Re.next('round_start');
    expect(r2p3.round).toBe(2);
    expect(r2p2.round).toBe(2);
  });

  it('supports late joiners without blocking the current round and activates them next round', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Alice', color: PLAYER_COLORS[0] });
    await p1.next('joined');

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'Bob', color: PLAYER_COLORS[1] });
    await p2.next('joined');

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    await p1.next('round_start');
    await p2.next('round_start');

    // Late joiner p3 arrives mid-round 1.
    const p3 = await connectWs(wsUrl);
    p3.send({ type: 'join', room: 'multi', name: 'Charlie', color: PLAYER_COLORS[2] });
    const j3 = await p3.next('joined');
    expect(j3.waitingNextRound).toBe(true);
    const lateStart = await p3.next('round_start');
    expect(lateStart.round).toBe(1);

    // Late joiner cannot submit in round 1.
    p3.send({ type: 'submit_guess', year: 2015 });
    expect((await p3.next('error')).code).toBe('LATE_JOINER');

    // p1 & p2 submit -> reveal happens without waiting for p3.
    p1.send({ type: 'submit_guess', year: 2015 });
    p2.send({ type: 'submit_guess', year: 2015 });
    const rev1 = await p3.next('round_reveal');
    expect(rev1.results.map((r) => r.name).sort()).toEqual(['Alice', 'Bob']);

    // p1 & p2 press ready -> round 2 starts and Charlie is now active!
    p1.send({ type: 'ready' });
    p2.send({ type: 'ready' });
    expect((await p3.next('round_start')).round).toBe(2);

    p1.send({ type: 'submit_guess', year: 2015 });
    p2.send({ type: 'submit_guess', year: 2015 });
    // Now round 2 waits for Charlie too (not revealed until Charlie submits).
    p3.send({ type: 'submit_guess', year: 2015 });
    const rev2 = await p3.next('round_reveal');
    expect(rev2.results.map((r) => r.name).sort()).toEqual(['Alice', 'Bob', 'Charlie']);
  });

  it('allows host skip (invalidating old token and clearing partial guesses) and rejects non-host skip', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Host', color: PLAYER_COLORS[0] });
    await p1.next('joined');

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'Guest', color: PLAYER_COLORS[1] });
    await p2.next('joined');

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    const r1 = await p1.next('round_start');
    await p2.next('round_start');

    // Non-host skip rejected.
    p2.send({ type: 'skip' });
    expect((await p2.next('error')).code).toBe('NOT_HOST');

    // p2 submits before skip; skip must clear that partial guess.
    p2.send({ type: 'submit_guess', year: 2012 });

    p1.send({ type: 'skip' });
    const r1New = await p1.next('round_start');
    const r1NewP2 = await p2.next('round_start');
    expect(r1New.round).toBe(1);
    expect(r1New.mediaUrl).toBe(r1NewP2.mediaUrl);
    expect(r1New.mediaUrl).not.toBe(r1.mediaUrl);

    // Old round token returns 404; new token returns 200.
    expect((await fetch(`${baseUrl}${r1.mediaUrl}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}${r1New.mediaUrl}`)).status).toBe(200);

    // p2 can submit again for the replacement photo.
    p2.send({ type: 'submit_guess', year: 2015 });
    p1.send({ type: 'submit_guess', year: 2015 });
    expect((await p1.next('round_reveal')).round).toBe(1);
  });

  it('enforces anti-spoiler guarantees, Range/206 media serving, EXIF stripping, and auth', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer({
      appPassword: 'secret',
      sessionSecret: 's'.repeat(32),
    });

    // Unauthenticated WS upgrade and game routes are rejected with 401.
    expect((await fetch(`${baseUrl}/api/game/lobby`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/game/scores`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/game/media/anything`)).status).toBe(401);
    await expect(connectWs(wsUrl)).rejects.toThrow(/401/);

    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    // Seed an uploaded JPEG fixture containing real EXIF GPS + date (no display_path).
    const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'photo-lisbon.jpg');
    const fixtureBytes = readFileSync(fixturePath);
    const origRel = application.ctx.storage.originalRel('lisbon_upload', 'jpg');
    writeFileSync(application.ctx.storage.abs(origRel), fixtureBytes);
    application.ctx.db
      .prepare(
        `INSERT INTO media (
          id, original_name, mime, kind, size, sha256, lat, lon, location_source,
          taken_at, uploaded_at, status, original_path, display_path,
          source_kind, event_name, event_key, is_home, game_eligible, dedupe_pending
        ) VALUES (
          'lisbon_upload', 'LISBON_SECRET_FILENAME.jpg', 'image/jpeg', 'photo', ?, 'sha_lisbon', 38.7223, -9.1393, 'exif',
          '2023-06-14T18:32:05+01:00', '2026-01-01T00:00:00Z', 'ready', ?, NULL,
          'upload', 'Lisbon Secret Trip', '2023/lisbon', 0, 1, 0
        )`,
      )
      .run(fixtureBytes.length, origRel);

    const p1 = await connectWs(wsUrl, { cookie });
    p1.send({ type: 'join', room: 'solo', name: 'SpyCheck', color: PLAYER_COLORS[0] });
    await p1.next('joined');
    await p1.next('room_state');

    p1.send({ type: 'start_game', mode: 'geo_time', rounds: 1, includeVideos: false });
    const roundState = await p1.next('room_state');
    const roundStart = await p1.next('round_start');

    // No answer or identifying strings anywhere in pre-reveal WS payloads.
    const serialized = JSON.stringify({ roundState, roundStart });
    for (const secret of ['lisbon_upload', 'LISBON_SECRET_FILENAME', 'Lisbon Secret Trip', '38.7223', '-9.1393', '2023-06-14']) {
      expect(serialized).not.toContain(secret);
    }

    // Fetch round media with auth cookie.
    const mediaRes = await fetch(`${baseUrl}${roundStart.mediaUrl}`, { headers: { cookie } });
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get('cache-control')).toBe('no-store');
    expect(mediaRes.headers.get('etag')).toBeNull();
    expect(mediaRes.headers.get('last-modified')).toBeNull();
    expect(mediaRes.headers.get('content-disposition')).toBeNull();

    // Served image must have EXIF GPS and date stripped!
    const servedBytes = Buffer.from(await mediaRes.arrayBuffer());
    const exif = await exifr.parse(servedBytes).catch(() => undefined);
    expect(exif?.latitude).toBeUndefined();
    expect(exif?.DateTimeOriginal).toBeUndefined();

    // Range/206 and 416 support.
    const rangeRes = await fetch(`${baseUrl}${roundStart.mediaUrl}`, {
      headers: { cookie, range: 'bytes=0-15' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('cache-control')).toBe('no-store');
    expect(rangeRes.headers.get('etag')).toBeNull();
    expect(rangeRes.headers.get('last-modified')).toBeNull();
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-15/${servedBytes.length}`);
    expect(Buffer.from(await rangeRes.arrayBuffer()).equals(servedBytes.subarray(0, 16))).toBe(true);

    const badRange = await fetch(`${baseUrl}${roundStart.mediaUrl}`, {
      headers: { cookie, range: `bytes=${servedBytes.length + 10}-` },
    });
    expect(badRange.status).toBe(416);

    // Invalid token returns 404.
    expect((await fetch(`${baseUrl}/api/game/media/nonexistent`, { headers: { cookie } })).status).toBe(404);
  });

  it('allows full gameplay and saving scores in READ_ONLY_MODE while still blocking media writes', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer({ readOnlyMode: true });
    await seedSyntheticNasItems(application, 2);

    // Media write still blocked with 403.
    const mediaDel = await fetch(`${baseUrl}/api/media/syn_0`, { method: 'DELETE' });
    expect(mediaDel.status).toBe(403);

    // Direct POST /api/game/scores works in READ_ONLY_MODE.
    const postScore = await fetch(`${baseUrl}/api/game/scores`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerName: 'Direct',
        mode: 'geo_time',
        rounds: 5,
        totalScore: 12345,
        avgDistanceKm: 42.5,
        avgYearDiff: 1.2,
      }),
    });
    expect(postScore.status).toBe(201);

    // Full WebSocket game works in READ_ONLY_MODE.
    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'ReadOnlyPlayer', color: PLAYER_COLORS[0] });
    await p1.next('joined');
    p1.send({ type: 'start_game', mode: 'geo_time', rounds: 1, includeVideos: false });
    const rs = await p1.next('round_start');
    expect((await fetch(`${baseUrl}${rs.mediaUrl}`)).status).toBe(200);

    p1.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2010 });
    await p1.next('round_reveal');
    p1.send({ type: 'ready' });
    await p1.next('game_over');

    const scores = (await (await fetch(`${baseUrl}/api/game/scores`)).json()) as {
      scores: Array<{ playerName: string }>;
    };
    expect(scores.scores.map((s) => s.playerName).sort()).toEqual(['Direct', 'ReadOnlyPlayer']);
  });
});
