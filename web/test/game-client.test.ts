import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameClient } from '../src/game/client';

/** Just enough of a browser WebSocket to script the server side. */
class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};

  constructor() {
    FakeSocket.all.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  emit(type: string, ev: unknown = {}) {
    for (const fn of this.listeners[type] ?? []) fn(ev);
  }
  receive(msg: Record<string, unknown>) {
    this.emit('message', { data: JSON.stringify(msg) });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  types() {
    return this.sent.map((m) => m.type);
  }
}

const joined = { type: 'joined', roomId: 'multi', roomType: 'multi', playerId: 'me', playerToken: 'tok' };
const socket = () => FakeSocket.all.at(-1)!;

async function joinedClient(): Promise<GameClient> {
  const client = new GameClient();
  await client.joinMulti('Alice', '#ff5d6c');
  socket().receive(joined);
  return client;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  const store = new Map<string, string>();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('location', { protocol: 'http:', host: 'test' });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('game client', () => {
  it('closes the socket when the page is left, and rejoins when it comes back', async () => {
    const client = await joinedClient();
    const first = socket();

    client.sleep();
    expect(first.readyState).toBe(3);

    await vi.advanceTimersByTimeAsync(2000);
    expect(socket()).not.toBe(first);
    expect(socket().sent.at(-1)).toMatchObject({ type: 'join', playerToken: 'tok' });
  });

  it('forgets an expired player token and goes back to watching', async () => {
    const client = await joinedClient();
    const lost = vi.fn();
    client.onSessionLost = lost;

    socket().receive({ type: 'error', code: 'INVALID_NAME', message: 'prénom requis' });

    expect(lost).toHaveBeenCalledOnce();
    expect(client.snap.joined).toBe(false);
    expect(client.snap.playerId).toBeNull();
    expect(localStorage.getItem('photo-planet:game-session')).toBeNull();
    expect(socket().types().at(-1)).toBe('watch');
  });

  it('replaces a silent socket and rejoins with the token', async () => {
    const client = await joinedClient();
    const first = socket();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.types().at(-1)).toBe('ping');
    first.receive({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.readyState).toBe(1);

    await vi.advanceTimersByTimeAsync(10_000); // that ping got no answer
    expect(first.readyState).toBe(3);
    expect(client.snap.connected).toBe(false);
    expect(client.ready()).toBe(false); // nothing can be sent: the caller is told

    await vi.advanceTimersByTimeAsync(1500);
    expect(socket()).not.toBe(first);
    expect(socket().sent[0]).toMatchObject({ type: 'join', playerToken: 'tok' });
  });

  it('checks the socket as soon as the page is visible again', async () => {
    const client = await joinedClient();
    const first = socket();
    client.wake();
    expect(first.types().at(-1)).toBe('ping');
    await vi.advanceTimersByTimeAsync(3000);
    expect(first.readyState).toBe(3);
  });

  it('keeps the socket on leave and drops the old room', async () => {
    const client = await joinedClient();
    socket().receive({ type: 'room_state', phase: 'lobby', players: [] });

    client.leave();
    await client.watchMulti();

    expect(client.snap.roomState).toBeNull();
    expect(socket().types().slice(-2)).toEqual(['leave', 'watch']);
    expect(FakeSocket.all).toHaveLength(1);
  });
});
