import { api } from '../api';
import {
  PLAYER_COLORS,
  type GameMode,
  type GameOverMessage,
  type GameSettings,
  type RoomStateMessage,
  type RoomType,
  type RoundRevealMessage,
  type RoundStartMessage,
  type ServerMessage,
} from './types';

const SESSION_KEY = 'photo-planet:game-session';
const PREF_KEY = 'photo-planet:game-prefs';
const TOKEN_TTL_MS = 4 * 3600_000;

interface SavedSession {
  playerToken: string;
  roomType: RoomType;
  roomId: string;
  savedAt: number;
}

interface SavedPrefs {
  name: string;
  color: string;
}

export interface GameClientSnapshot {
  connected: boolean;
  joined: boolean;
  playerId: string | null;
  roomType: RoomType | null;
  /** Live state of the room the player is in, or the watched multi room in the lobby. */
  roomState: RoomStateMessage | null;
  roundStart: RoundStartMessage | null;
  roundReveal: RoundRevealMessage | null;
  gameOver: GameOverMessage | null;
}

type Listener = (snap: GameClientSnapshot) => void;

export function loadGamePrefs(): SavedPrefs {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedPrefs>;
      const color =
        typeof parsed.color === 'string' && (PLAYER_COLORS as readonly string[]).includes(parsed.color)
          ? parsed.color
          : PLAYER_COLORS[0];
      return { name: typeof parsed.name === 'string' ? parsed.name : '', color };
    }
  } catch {
    // ignore storage errors
  }
  return { name: '', color: PLAYER_COLORS[0] };
}

export function saveGamePrefs(name: string, color: string): void {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({ name, color }));
  } catch {
    // ignore storage errors
  }
}

function loadSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedSession>;
    if (
      typeof parsed.playerToken === 'string' &&
      (parsed.roomType === 'multi' || parsed.roomType === 'solo') &&
      typeof parsed.roomId === 'string' &&
      typeof parsed.savedAt === 'number' &&
      Date.now() - parsed.savedAt < TOKEN_TTL_MS
    ) {
      return parsed as SavedSession;
    }
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveSession(s: SavedSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  } catch {
    // ignore storage errors
  }
}

export function clearGameSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore storage errors
  }
}

export class GameClient {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private pendingSoloStart: GameSettings | null = null;
  private reconnectTimer: number | undefined;
  private intentionalClose = false;
  private listeners = new Set<Listener>();

  onError: ((code: string, message: string) => void) | null = null;
  onUnauthorized: (() => void) | null = null;

  snap: GameClientSnapshot = {
    connected: false,
    joined: false,
    playerId: null,
    roomType: null,
    roomState: null,
    roundStart: null,
    roundReveal: null,
    gameOver: null,
  };

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.snap);
  }

  async ensureConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;

    this.intentionalClose = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${location.host}/api/game/ws`);
      this.ws = ws;
      let opened = false;

      ws.addEventListener('open', () => {
        opened = true;
        this.connectPromise = null;
        this.snap = { ...this.snap, connected: true };
        this.emit();
        resolve();
      });

      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as ServerMessage;
          this.handleMessage(msg);
        } catch (err) {
          console.error('invalid game ws message', err);
        }
      });

      ws.addEventListener('close', () => {
        const wasCurrent = this.ws === ws;
        if (wasCurrent) this.ws = null;
        if (!opened) {
          this.connectPromise = null;
          void this.checkAuthAndReject(reject);
          return;
        }
        if (wasCurrent) {
          this.snap = { ...this.snap, connected: false };
          this.emit();
          if (!this.intentionalClose) {
            this.scheduleReconnect();
          }
        }
      });

      ws.addEventListener('error', () => {
        if (!opened) {
          this.connectPromise = null;
          void this.checkAuthAndReject(reject);
        }
      });
    });
    return this.connectPromise;
  }

  private async checkAuthAndReject(reject: (err: Error) => void): Promise<void> {
    try {
      const cfg = await api.config();
      if (cfg.authRequired && !cfg.authenticated) {
        this.onUnauthorized?.();
      }
    } catch {
      // ignore config probe errors
    }
    reject(new Error('Connexion au jeu impossible'));
  }

  private scheduleReconnect(): void {
    clearTimeout(this.reconnectTimer);
    const saved = loadSession();
    if (!saved && !this.snap.joined) return;
    this.reconnectTimer = window.setTimeout(async () => {
      try {
        await this.ensureConnected();
        const session = loadSession();
        if (session) {
          this.send({
            type: 'join',
            room: session.roomType,
            roomId: session.roomId,
            playerToken: session.playerToken,
          });
        } else {
          this.send({ type: 'watch' });
        }
      } catch {
        if (!this.intentionalClose) this.scheduleReconnect();
      }
    }, 1500);
  }

  async openLobby(): Promise<void> {
    await this.ensureConnected();
    const session = loadSession();
    if (session && !this.snap.joined) {
      this.send({
        type: 'join',
        room: session.roomType,
        roomId: session.roomId,
        playerToken: session.playerToken,
      });
    } else if (!this.snap.joined) {
      this.send({ type: 'watch' });
    }
  }

  async watchMulti(): Promise<void> {
    await this.ensureConnected();
    this.send({ type: 'watch' });
  }

  async joinMulti(name: string, color: string): Promise<void> {
    saveGamePrefs(name, color);
    this.pendingSoloStart = null;
    await this.ensureConnected();
    this.send({ type: 'join', room: 'multi', name, color });
  }

  async startSolo(name: string, color: string, settings: GameSettings): Promise<void> {
    saveGamePrefs(name, color);
    await this.ensureConnected();
    if (this.snap.joined && this.snap.roomType === 'solo' && this.snap.roomState?.phase === 'lobby') {
      this.startGame(settings);
      return;
    }
    this.pendingSoloStart = settings;
    this.send({ type: 'join', room: 'solo', name, color });
  }

  updateSettings(partial: Partial<{ mode: GameMode; rounds: number; includeVideos: boolean }>): void {
    this.send({ type: 'update_settings', ...partial });
  }

  startGame(settings?: Partial<GameSettings>): void {
    this.send({ type: 'start_game', ...settings });
  }

  submitGuess(lat: number | null, lon: number | null, year: number): void {
    this.send({ type: 'submit_guess', lat, lon, year });
  }

  voteSkip(vote = true): void {
    this.send({ type: 'vote_skip', vote });
  }

  continueWithout(playerId: string): void {
    this.send({ type: 'continue_without', playerId });
  }

  ready(): void {
    this.send({ type: 'ready' });
  }

  playAgain(): void {
    this.send({ type: 'play_again' });
  }

  leave(): void {
    this.pendingSoloStart = null;
    clearGameSession();
    if (this.snap.joined && this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'leave' });
    }
    this.snap = {
      ...this.snap,
      joined: false,
      playerId: null,
      roomType: null,
      roundStart: null,
      roundReveal: null,
      gameOver: null,
    };
    this.emit();
  }

  disconnect(): void {
    this.intentionalClose = true;
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
    this.snap = {
      connected: false,
      joined: false,
      playerId: null,
      roomType: null,
      roomState: null,
      roundStart: null,
      roundReveal: null,
      gameOver: null,
    };
    this.emit();
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private handleMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'joined': {
        saveSession({
          playerToken: msg.playerToken,
          roomType: msg.roomType,
          roomId: msg.roomId,
          savedAt: Date.now(),
        });
        this.snap = {
          ...this.snap,
          joined: true,
          playerId: msg.playerId,
          roomType: msg.roomType,
        };
        if (this.pendingSoloStart && msg.roomType === 'solo') {
          const settings = this.pendingSoloStart;
          this.pendingSoloStart = null;
          this.startGame(settings);
        }
        this.emit();
        break;
      }
      case 'room_state': {
        this.snap = {
          ...this.snap,
          roomState: msg,
          ...(msg.phase === 'lobby' ? { roundStart: null, roundReveal: null, gameOver: null } : null),
        };
        this.emit();
        break;
      }
      case 'round_start': {
        this.snap = {
          ...this.snap,
          roundStart: msg,
          roundReveal: null,
          gameOver: null,
        };
        this.emit();
        break;
      }
      case 'player_submitted': {
        if (!this.snap.roomState) break;
        const players = this.snap.roomState.players.map((p) =>
          p.id === msg.playerId ? { ...p, submitted: true } : p,
        );
        this.snap = { ...this.snap, roomState: { ...this.snap.roomState, players } };
        this.emit();
        break;
      }
      case 'skip_vote': {
        if (!this.snap.roomState) break;
        const players = this.snap.roomState.players.map((p) =>
          p.id === msg.playerId ? { ...p, votedSkip: msg.voted } : p,
        );
        this.snap = { ...this.snap, roomState: { ...this.snap.roomState, players } };
        this.emit();
        break;
      }
      case 'round_reveal': {
        this.snap = {
          ...this.snap,
          roundReveal: msg,
        };
        this.emit();
        break;
      }
      case 'player_ready': {
        if (!this.snap.roomState) break;
        const players = this.snap.roomState.players.map((p) =>
          p.id === msg.playerId ? { ...p, ready: true } : p,
        );
        this.snap = { ...this.snap, roomState: { ...this.snap.roomState, players } };
        this.emit();
        break;
      }
      case 'game_over': {
        this.snap = {
          ...this.snap,
          gameOver: msg,
        };
        this.emit();
        break;
      }
      case 'error': {
        if (!this.snap.joined && (msg.code === 'INVALID_NAME' || msg.code === 'NOT_JOINED')) {
          // Stale reconnect token: clear and fall back to watching multi lobby.
          clearGameSession();
          this.send({ type: 'watch' });
          break;
        }
        this.pendingSoloStart = null;
        this.onError?.(msg.code, msg.message);
        break;
      }
    }
  }
}
