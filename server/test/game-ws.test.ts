import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import exifr from 'exifr';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { GameManager } from '../src/game/manager.js';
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

  it('supports unanimous vote_skip (and solo 1-tap), retracting votes, and clearing partial guesses', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 4);

    // Watcher sees live multi lobby updates before joining.
    const watcher = await connectWs(wsUrl);
    watcher.send({ type: 'watch' });
    expect((await watcher.next('room_state')).players).toHaveLength(0);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Host', color: PLAYER_COLORS[0] });
    await p1.next('joined');
    expect((await watcher.next('room_state')).players).toHaveLength(1);

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'Guest', color: PLAYER_COLORS[1] });
    await p2.next('joined');
    await watcher.close();

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    const r1 = await p1.next('round_start');
    await p2.next('round_start');

    // Old host-only skip is rejected as unknown.
    p1.send({ type: 'skip' });
    expect((await p1.next('error')).code).toBe('UNKNOWN_TYPE');

    // p2 submits before voting; single vote does NOT replace yet.
    p2.send({ type: 'submit_guess', year: 2012 });
    p1.send({ type: 'vote_skip' });
    const v1 = await p1.next('skip_vote');
    expect(v1).toEqual({ type: 'skip_vote', playerId: expect.any(String), voted: true });

    // p1 retracts vote, then votes again, then p2 votes -> unanimous!
    p1.send({ type: 'vote_skip', vote: false });
    expect((await p1.next('skip_vote')).voted).toBe(false);

    p1.send({ type: 'vote_skip' });
    await p1.next('skip_vote');
    p2.send({ type: 'vote_skip' });

    const r1New = await p1.next('round_start');
    const r1NewP2 = await p2.next('round_start');
    expect(r1New.round).toBe(1);
    expect(r1New.mediaUrl).toBe(r1NewP2.mediaUrl);
    expect(r1New.mediaUrl).not.toBe(r1.mediaUrl);

    // Old round token returns 404; new token returns 200.
    expect((await fetch(`${baseUrl}${r1.mediaUrl}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}${r1New.mediaUrl}`)).status).toBe(200);

    // p2's partial guess was cleared, so p2 can submit again for the replacement photo.
    p2.send({ type: 'submit_guess', year: 2015 });
    p1.send({ type: 'submit_guess', year: 2015 });
    expect((await p1.next('round_reveal')).round).toBe(1);

    // Solo: 1 tap on vote_skip replaces immediately.
    const solo = await connectWs(wsUrl);
    solo.send({ type: 'join', room: 'solo', name: 'SoloVote', color: PLAYER_COLORS[0] });
    await solo.next('joined');
    solo.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    const sr1 = await solo.next('round_start');
    solo.send({ type: 'vote_skip' });
    const sr1New = await solo.next('round_start');
    expect(sr1New.round).toBe(1);
    expect(sr1New.mediaUrl).not.toBe(sr1.mediaUrl);
  });

  it('never lets the host continue without themselves', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 2);

    const host = await connectWs(wsUrl);
    host.send({ type: 'join', room: 'multi', name: 'Alice', color: PLAYER_COLORS[0] });
    const j1 = await host.next('joined');
    const guest = await connectWs(wsUrl);
    guest.send({ type: 'join', room: 'multi', name: 'Bob', color: PLAYER_COLORS[1] });
    await guest.next('joined');
    host.send({ type: 'start_game', mode: 'time_only', rounds: 1, includeVideos: false });
    await guest.next('round_start');

    guest.send({ type: 'submit_guess', year: 2011 });
    await host.next('player_submitted');
    host.send({ type: 'continue_without', playerId: j1.playerId });
    expect((await host.next('error')).code).toBe('INVALID_TARGET');
  });

  it('answers ping, keeps the socket open on leave, and reports the library years and the media kind', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3); // taken 2010, 2011 and 2012

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'ping' });
    await p1.next('pong');

    p1.send({ type: 'join', room: 'multi', name: 'Alice', color: PLAYER_COLORS[0] });
    await p1.next('joined');
    expect((await p1.next('room_state')).yearRange).toEqual({ min: 2010, max: 2012 });

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 1, includeVideos: false });
    await p1.next('round_start');
    p1.send({ type: 'submit_guess', year: 2011 });
    expect((await p1.next('round_reveal')).kind).toBe('photo');

    p1.messages.length = 0;
    p1.send({ type: 'leave' });
    p1.send({ type: 'watch' });
    expect((await p1.next('room_state')).players).toHaveLength(0);
    expect(p1.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('terminates a socket that stops answering protocol pings', () => {
    vi.useFakeTimers();
    try {
      app = testApp();
      const manager = new GameManager({ db: app.ctx.db, places: app.ctx.places });
      const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), terminate: vi.fn() });
      manager.attachSocket(socket as unknown as WebSocket);

      vi.advanceTimersByTime(20_000);
      expect(socket.ping).toHaveBeenCalledTimes(1);
      socket.emit('pong');
      vi.advanceTimersByTime(20_000);
      expect(socket.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(20_000); // the second ping went unanswered
      expect(socket.terminate).toHaveBeenCalledTimes(1);
      socket.emit('close');
      manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows host continue_without when all other connected players confirmed, scoring 0 and rejoining next round', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Alice', color: PLAYER_COLORS[0] });
    const j1 = await p1.next('joined');

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'Bob', color: PLAYER_COLORS[1] });
    const j2 = await p2.next('joined');

    const p3 = await connectWs(wsUrl);
    p3.send({ type: 'join', room: 'multi', name: 'Charlie', color: PLAYER_COLORS[2] });
    const j3 = await p3.next('joined');

    p1.send({ type: 'start_game', mode: 'geo_time', rounds: 2, includeVideos: false });
    await p1.next('round_start');
    await p2.next('round_start');
    await p3.next('round_start');

    // Non-host cannot continue_without.
    p2.send({ type: 'continue_without', playerId: j3.playerId });
    expect((await p2.next('error')).code).toBe('NOT_HOST');

    // Host cannot continue_without while another player (Bob) still hasn't confirmed.
    p1.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2010 });
    p1.send({ type: 'continue_without', playerId: j3.playerId });
    expect((await p1.next('error')).code).toBe('PLAYERS_STILL_GUESSING');

    // Once Bob confirms too, host can continue without Charlie.
    p2.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2010 });
    await p1.next('player_submitted');
    p1.send({ type: 'continue_without', playerId: j3.playerId });

    const rev1 = await p1.next('round_reveal');
    await p3.next('round_reveal');
    expect(rev1.round).toBe(1);
    const charlieRes1 = rev1.results.find((r) => r.playerId === j3.playerId)!;
    expect(charlieRes1.guess).toBeNull();
    expect(charlieRes1.roundScore).toBe(0);
    expect(charlieRes1.totalScore).toBe(0);

    // Charlie cannot submit in round 1 after being excluded, and does not block advancing.
    p1.send({ type: 'ready' });
    p2.send({ type: 'ready' });

    const r2 = await p3.next('round_start');
    expect(r2.round).toBe(2);

    // Charlie rejoins round 2 normally!
    p1.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2011 });
    p2.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2011 });
    p3.send({ type: 'submit_guess', lat: 48.85, lon: 2.35, year: 2011 });
    const rev2 = await p3.next('round_reveal');
    expect(rev2.round).toBe(2);
    const charlieRes2 = rev2.results.find((r) => r.playerId === j3.playerId)!;
    expect(charlieRes2.guess).not.toBeNull();
    expect(charlieRes2.roundScore).toBeGreaterThan(0);
    void j1;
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

  it('allows full gameplay and automatic score saving in READ_ONLY_MODE while blocking HTTP writes', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer({ readOnlyMode: true });
    await seedSyntheticNasItems(application, 2);

    // Media write still blocked with 403; POST /api/game/scores is removed (403 in RO mode).
    const mediaDel = await fetch(`${baseUrl}/api/media/syn_0`, { method: 'DELETE' });
    expect(mediaDel.status).toBe(403);
    expect((await fetch(`${baseUrl}/api/game/scores`, { method: 'POST', body: '{}' })).status).toBe(403);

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
    expect(scores.scores.map((s) => s.playerName)).toEqual(['ReadOnlyPlayer']);
  });

  it('waits for a player whose connection drops in a round or on the result screen, but not for ever', async () => {
    const { app: application, wsUrl } = await startServer({ gameAwayMs: 600 });
    await seedSyntheticNasItems(application, 4);
    const a = await connectWs(wsUrl);
    a.send({ type: 'join', room: 'multi', name: 'A', color: PLAYER_COLORS[0] });
    await a.next('joined');
    const b = await connectWs(wsUrl);
    b.send({ type: 'join', room: 'multi', name: 'B', color: PLAYER_COLORS[1] });
    const jb = await b.next('joined');
    const back = async () => {
      const c = await connectWs(wsUrl);
      c.send({ type: 'join', room: 'multi', playerToken: jb.playerToken });
      await c.next('joined');
      return c;
    };
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const got = (type: string) => a.messages.some((m) => m.type === type);

    a.send({ type: 'start_game', mode: 'time_only', rounds: 3, includeVideos: false });
    await a.next('round_start');
    await b.close();
    a.send({ type: 'submit_guess', year: 2015 });
    await pause(200);
    expect(got('round_reveal')).toBe(false);
    const state = a.messages.filter((m) => m.type === 'room_state').at(-1)!;
    expect(state.players.find((p) => p.name === 'B')).toMatchObject({ connected: true, away: true });
    const b2 = await back();
    b2.send({ type: 'submit_guess', year: 2016 });
    await a.next('round_reveal');

    // Result screen: B looks elsewhere, A is ready -> still there when B returns.
    await b2.close();
    a.send({ type: 'ready' });
    await pause(200);
    expect(got('round_start')).toBe(false);
    const b3 = await back();
    expect((await b3.next('round_reveal')).round).toBe(1);
    b3.send({ type: 'ready' });
    expect((await a.next('round_start')).round).toBe(2);

    // B never returns: the game goes on once the wait is over.
    await b3.close();
    a.send({ type: 'submit_guess', year: 2015 });
    expect((await a.next('round_reveal')).round).toBe(2);
  });

  it('ends a timed round without the players who did not answer, and tells a returning player the time left', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 4);
    const a = await connectWs(wsUrl);
    a.send({ type: 'join', room: 'multi', name: 'A', color: PLAYER_COLORS[0] });
    await a.next('joined');
    const b = await connectWs(wsUrl);
    b.send({ type: 'join', room: 'multi', name: 'B', color: PLAYER_COLORS[1] });
    const jb = await b.next('joined');
    a.send({ type: 'start_game', mode: 'time_only', rounds: 1, includeVideos: false, roundSeconds: 1 });
    expect((await a.next('round_start')).msLeft).toBeGreaterThan(900);
    a.send({ type: 'submit_guess', year: 2015 });

    await b.close();
    const c = await connectWs(wsUrl);
    c.send({ type: 'join', room: 'multi', name: 'C', color: PLAYER_COLORS[2] });
    await c.next('joined');
    // A answered and is alone: revealed at once. Next game: nobody answers.
    expect((await a.next('round_reveal')).results.find((r) => r.name === 'B')?.guess).toBeNull();
    a.send({ type: 'ready' });
    await a.next('game_over');
    a.send({ type: 'play_again' });
    a.send({ type: 'start_game', mode: 'time_only', rounds: 1, includeVideos: false, roundSeconds: 1 });
    await a.next('round_start');
    await new Promise((r) => setTimeout(r, 300));
    const bBack = await connectWs(wsUrl);
    bBack.send({ type: 'join', room: 'multi', name: 'B', color: PLAYER_COLORS[3], playerToken: jb.playerToken });
    const left = (await bBack.next('round_start')).msLeft!;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(800);
    a.send({ type: 'submit_guess', year: 2015 });
    const reveal = await a.next('round_reveal');
    expect(reveal.results.find((r) => r.name === 'A')?.guess?.year).toBe(2015);
    expect(reveal.results.find((r) => r.name === 'C')?.guess).toBeNull();
  });

  it('lets someone who joins after everyone else left mid-game play the next round at once', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 4);
    const g1 = await connectWs(wsUrl);
    g1.send({ type: 'join', room: 'multi', name: 'G1', color: PLAYER_COLORS[3] });
    await g1.next('joined');
    g1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    await g1.next('round_start');
    await g1.close();
    await new Promise((r) => setTimeout(r, 30));
    const gNew = await connectWs(wsUrl);
    gNew.send({ type: 'join', room: 'multi', name: 'GNew', color: PLAYER_COLORS[4] });
    expect((await gNew.next('round_start')).round).toBe(1);
    expect((await gNew.next('round_start')).round).toBe(2);
    gNew.send({ type: 'submit_guess', year: 2015 });
    expect((await gNew.next('round_reveal')).results.map((r) => r.name)).toContain('GNew');
  });

  it('prevents stuck rounds on leave-while-other-disconnected, reconnect-after-all-disconnect, and late-joiner-only', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 4);

    // Case A(1): P1 disconnects, then P2 leaves -> roundToken stays valid and P1 can reconnect and continue.
    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'P1', color: PLAYER_COLORS[0] });
    const j1 = await p1.next('joined');
    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'multi', name: 'P2', color: PLAYER_COLORS[1] });
    const j2 = await p2.next('joined');

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    const r1 = await p1.next('round_start');
    await p2.next('round_start');

    await p1.close();
    p2.send({ type: 'leave' });
    await new Promise((r) => setTimeout(r, 30));

    // Token must still be valid for P1 to reconnect.
    expect((await fetch(`${baseUrl}${r1.mediaUrl}`)).status).toBe(200);

    const p1Re = await connectWs(wsUrl);
    p1Re.send({ type: 'join', room: 'multi', playerToken: j1.playerToken });
    expect((await p1Re.next('joined')).reconnected).toBe(true);
    const r1Catchup = await p1Re.next('round_start');
    expect(r1Catchup.mediaUrl).toBe(r1.mediaUrl);

    // If P1 also leaves now, room is empty and resets cleanly to lobby (token invalidated).
    p1Re.send({ type: 'leave' });
    await new Promise((r) => setTimeout(r, 30));
    expect((await fetch(`${baseUrl}${r1.mediaUrl}`)).status).toBe(404);
    expect(await (await fetch(`${baseUrl}/api/game/lobby`)).json()).toEqual({
      open: false,
      phase: 'lobby',
      playerCount: 0,
      connectedCount: 0,
    });

    // Case A(2): Everyone disconnects during guessing (after P1 submitted) and during reveal (after P1 ready).
    const a1 = await connectWs(wsUrl);
    a1.send({ type: 'join', room: 'multi', name: 'A1', color: PLAYER_COLORS[0] });
    const ja1 = await a1.next('joined');
    const a2 = await connectWs(wsUrl);
    a2.send({ type: 'join', room: 'multi', name: 'A2', color: PLAYER_COLORS[1] });
    const ja2 = await a2.next('joined');

    a1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    await a1.next('round_start');
    await a2.next('round_start');

    // A1 submits, A1 disconnects, then A2 disconnects -> room is empty in guessing.
    a1.send({ type: 'submit_guess', year: 2015 });
    await a1.next('player_submitted');
    await a1.close();
    await a2.close();

    // A1 reconnects -> checkReveal re-runs and reveals immediately because A2 is disconnected!
    const a1Re = await connectWs(wsUrl);
    a1Re.send({ type: 'join', room: 'multi', playerToken: ja1.playerToken });
    await a1Re.next('joined');
    expect((await a1Re.next('round_reveal')).round).toBe(1);

    // A2 reconnects in reveal; A1 presses ready, A1 disconnects, A2 disconnects -> room empty in reveal.
    const a2Re = await connectWs(wsUrl);
    a2Re.send({ type: 'join', room: 'multi', playerToken: ja2.playerToken });
    await a2Re.next('round_reveal');

    a1Re.send({ type: 'ready' });
    await a1Re.next('player_ready');
    await a1Re.close();
    await a2Re.close();

    // A1 reconnects -> checkAdvance re-runs and immediately starts round 2!
    const a1Re2 = await connectWs(wsUrl);
    a1Re2.send({ type: 'join', room: 'multi', playerToken: ja1.playerToken });
    await a1Re2.next('joined');
    expect((await a1Re2.next('round_start')).round).toBe(2);

    // Case A(3): Only late joiner left connected -> must not freeze (advances or finishes game).
    const late = await connectWs(wsUrl);
    late.send({ type: 'join', room: 'multi', name: 'Late', color: PLAYER_COLORS[2] });
    expect((await late.next('joined')).waitingNextRound).toBe(true);
    await late.next('round_start');

    // A1 (the only active player in round 2) leaves -> only Late is connected on final round -> game_over!
    a1Re2.send({ type: 'leave' });
    expect((await late.next('game_over')).rounds).toBe(2);
    late.send({ type: 'leave' });
    await new Promise((r) => setTimeout(r, 30));

    // Case A(3) mid-game: round 1 of 2, active players disconnect while late joiner is connected -> advances to round 2.
    const b1 = await connectWs(wsUrl);
    b1.send({ type: 'join', room: 'multi', name: 'B1', color: PLAYER_COLORS[0] });
    await b1.next('joined');
    b1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    await b1.next('round_start');

    const bLate = await connectWs(wsUrl);
    bLate.send({ type: 'join', room: 'multi', name: 'BLate', color: PLAYER_COLORS[1] });
    expect((await bLate.next('joined')).waitingNextRound).toBe(true);
    await bLate.next('round_start');

    await b1.close();
    const r2Late = await bLate.next('round_start');
    expect(r2Late.round).toBe(2);
    // BLate is now active and can submit!
    bLate.send({ type: 'submit_guess', year: 2015 });
    expect((await bLate.next('round_reveal')).round).toBe(2);
    void j2;
  });

  it('handles same-socket re-join cleanly without closing ws or leaving zombie players', async () => {
    const { app: application, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 2);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Alice', color: PLAYER_COLORS[0] });
    await p1.next('joined');
    await p1.next('room_state');

    // Invalid re-join on same socket returns error and keeps socket open + existing player intact.
    p1.send({ type: 'join', room: 'multi', name: '', color: PLAYER_COLORS[0] });
    expect((await p1.next('error')).code).toBe('INVALID_NAME');

    // Valid re-join on same socket with same color keeps socket open and replaces Alice with Alice2 (no zombie).
    p1.send({ type: 'join', room: 'multi', name: 'Alice2', color: PLAYER_COLORS[0] });
    const j2 = await p1.next('joined');
    expect(j2.reconnected).toBe(false);
    const s2 = await p1.next('room_state');
    expect(s2.players).toHaveLength(1);
    expect(s2.players[0]!.name).toBe('Alice2');
    expect(p1.ws.readyState).toBe(WebSocket.OPEN);

    // Switch from multi to solo on the same socket.
    p1.send({ type: 'join', room: 'solo', name: 'SoloAlice', color: PLAYER_COLORS[1] });
    const jSolo = await p1.next('joined');
    expect(jSolo.roomType).toBe('solo');
    expect(p1.ws.readyState).toBe(WebSocket.OPEN);
    p1.send({ type: 'start_game', mode: 'time_only', rounds: 1, includeVideos: false });
    expect((await p1.next('round_start')).round).toBe(1);
  });

  it('recycles used items for short decks, keeps skip non-duplicating and continuous, and hardens media/WS', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer();
    await seedSyntheticNasItems(application, 3);

    // 1. Deck recycling: play 2-round game, play_again, then start 3-round game (1 unseen + 2 recycled).
    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'multi', name: 'Host', color: PLAYER_COLORS[0] });
    await p1.next('joined');

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 2, includeVideos: false });
    await p1.next('round_start');
    p1.send({ type: 'submit_guess', year: 2015 });
    await p1.next('round_reveal');
    p1.send({ type: 'ready' });
    await p1.next('round_start');
    p1.send({ type: 'submit_guess', year: 2015 });
    await p1.next('round_reveal');
    p1.send({ type: 'ready' });
    await p1.next('game_over');

    p1.send({ type: 'play_again' });
    await p1.next('room_state');

    p1.send({ type: 'start_game', mode: 'time_only', rounds: 3, includeVideos: false });
    const seenUrls = new Set<string>();
    for (let r = 1; r <= 3; r++) {
      const rs = await p1.next('round_start');
      expect(rs.round).toBe(r);
      expect(rs.totalRounds).toBe(3);
      seenUrls.add(rs.mediaUrl);
      p1.send({ type: 'submit_guess', year: 2015 });
      await p1.next('round_reveal');
      p1.send({ type: 'ready' });
    }
    await p1.next('game_over');
    expect(seenUrls.size).toBe(3);

    // 2. Skip when no replacement exists outside current deck: splices item without jumping round number.
    p1.send({ type: 'play_again' });
    await p1.next('room_state');
    p1.send({ type: 'start_game', mode: 'time_only', rounds: 3, includeVideos: false });
    const r1 = await p1.next('round_start');
    expect(r1.round).toBe(1);
    expect(r1.totalRounds).toBe(3);

    p1.send({ type: 'vote_skip' });
    const r1AfterSkip = await p1.next('round_start');
    expect(r1AfterSkip.round).toBe(1);
    expect(r1AfterSkip.totalRounds).toBe(2);
    expect(r1AfterSkip.mediaUrl).not.toBe(r1.mediaUrl);

    // 3. POST /api/game/scores does not exist (404 when writable).
    expect((await fetch(`${baseUrl}/api/game/scores`, { method: 'POST', body: '{}' })).status).toBe(404);

    // 4. WebSocket maxPayload (16 KB) terminates offending client without crashing server or other player.
    const bad = await connectWs(wsUrl);
    const closedPromise = new Promise<void>((resolve) => bad.ws.once('close', () => resolve()));
    bad.ws.send('x'.repeat(32 * 1024));
    await closedPromise;

    // Host p1 still works normally after bad client exceeded maxPayload.
    p1.send({ type: 'submit_guess', year: 2015 });
    expect((await p1.next('round_reveal')).round).toBe(1);
  });

  it('strips EXIF from HEIC-derived upload display files, caches per round, and fails closed on corrupt photos', async () => {
    const { app: application, baseUrl, wsUrl } = await startServer();
    const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'photo-lisbon.jpg');
    const fixtureBytes = readFileSync(fixturePath);

    // Simulate an uploaded HEIC whose derived display.jpg still carries EXIF GPS/Date.
    const heicDisplayRel = application.ctx.storage.derivedRel('heic_up', 'display.jpg');
    mkdirSync(path.dirname(application.ctx.storage.abs(heicDisplayRel)), { recursive: true });
    writeFileSync(application.ctx.storage.abs(heicDisplayRel), fixtureBytes);
    application.ctx.db
      .prepare(
        `INSERT INTO media (
          id, original_name, mime, kind, size, sha256, lat, lon, location_source,
          taken_at, uploaded_at, status, original_path, display_path,
          source_kind, event_name, event_key, is_home, game_eligible, dedupe_pending
        ) VALUES (
          'heic_up', 'heic.heic', 'image/heic', 'photo', ?, 'sha_heic', 38.7223, -9.1393, 'exif',
          '2023-06-14T18:32:05+01:00', '2026-01-01T00:00:00Z', 'ready', 'originals/heic_up.heic', ?,
          'upload', 'Trip', '2023/heic', 0, 1, 0
        )`,
      )
      .run(fixtureBytes.length, heicDisplayRel);

    const p1 = await connectWs(wsUrl);
    p1.send({ type: 'join', room: 'solo', name: 'ExifCheck', color: PLAYER_COLORS[0] });
    await p1.next('joined');
    p1.send({ type: 'start_game', mode: 'geo_time', rounds: 1, includeVideos: false });
    const rs1 = await p1.next('round_start');

    const res1 = await fetch(`${baseUrl}${rs1.mediaUrl}`);
    expect(res1.status).toBe(200);
    const bytes1 = Buffer.from(await res1.arrayBuffer());
    const exif = await exifr.parse(bytes1).catch(() => undefined);
    expect(exif?.latitude).toBeUndefined();
    expect(exif?.DateTimeOriginal).toBeUndefined();

    // Cached per round: second fetch returns identical bytes even if source file is removed.
    writeFileSync(application.ctx.storage.abs(heicDisplayRel), Buffer.from('corrupted-after-cache'));
    const res2 = await fetch(`${baseUrl}${rs1.mediaUrl}`);
    expect(res2.status).toBe(200);
    expect(Buffer.from(await res2.arrayBuffer()).equals(bytes1)).toBe(true);
    await p1.close();

    // Corrupt upload photo on a fresh round must fail closed (never leak raw file bytes).
    application.ctx.db.prepare('DELETE FROM media').run();
    const badRel = application.ctx.storage.originalRel('bad_img', 'jpg');
    writeFileSync(application.ctx.storage.abs(badRel), Buffer.from('NOT_A_REAL_JPEG_SECRET_BYTES'));
    application.ctx.db
      .prepare(
        `INSERT INTO media (
          id, original_name, mime, kind, size, sha256, lat, lon, location_source,
          taken_at, uploaded_at, status, original_path, display_path,
          source_kind, event_name, event_key, is_home, game_eligible, dedupe_pending
        ) VALUES (
          'bad_img', 'bad.jpg', 'image/jpeg', 'photo', 28, 'sha_bad', 48.85, 2.35, 'manual',
          '2020-01-01', '2026-01-01T00:00:00Z', 'ready', ?, NULL,
          'upload', 'Trip', '2020/bad', 0, 1, 0
        )`,
      )
      .run(badRel);

    const p2 = await connectWs(wsUrl);
    p2.send({ type: 'join', room: 'solo', name: 'FailClosed', color: PLAYER_COLORS[0] });
    await p2.next('joined');
    p2.send({ type: 'start_game', mode: 'geo_time', rounds: 1, includeVideos: false });
    const rsBad = await p2.next('round_start');
    const badRes = await fetch(`${baseUrl}${rsBad.mediaUrl}`);
    expect(badRes.status).toBe(404);
  });
});
