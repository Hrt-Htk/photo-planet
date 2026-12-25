import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import type { DB } from '../db.js';
import type { Places } from '../geo/places.js';
import type { MediaRow } from '../media/types.js';
import { drawDeck, drawReplacement, ELIGIBLE_SQL } from './deck.js';
import { saveGameScore } from './scores.js';
import { parseTakenYear, scoreRound } from './scoring.js';
import {
  PLAYER_COLORS,
  type GameMode,
  type GamePhase,
  type GameSettings,
  type LobbySummary,
  type PlayerGuess,
  type PlayerStanding,
  type PublicPlayer,
  type RoomType,
  type RoundAnswer,
  type RoundPlayerResult,
  type ServerMessage,
  type YearRange,
} from './types.js';

const DEFAULT_DISCONNECT_TTL_MS = 5 * 60_000;
const DEFAULT_EMPTY_ROOM_TTL_MS = 5 * 60_000;
const HEARTBEAT_MS = 20_000;
/** Extra time after the countdown, for answers the clients send as it hits zero. */
const ROUND_GRACE_MS = 1500;
const MIN_YEAR = 1900;
const MAX_YEAR = 2100;

interface PlayerSlot {
  id: string;
  token: string;
  name: string;
  color: string;
  connected: boolean;
  ws: WebSocket | null;
  score: number;
  distanceSum: number;
  distanceCount: number;
  yearDiffSum: number;
  yearDiffCount: number;
  participated: boolean;
  waitingNextRound: boolean;
  disconnectTimer: NodeJS.Timeout | undefined;
}

interface GameRoom {
  roomId: string;
  roomType: RoomType;
  phase: GamePhase;
  settings: GameSettings;
  hostId: string | null;
  players: PlayerSlot[];
  usedMediaIds: Set<string>;
  deck: MediaRow[];
  roundIndex: number;
  roundToken: string | null;
  roundGuesses: Map<string, PlayerGuess>;
  roundReady: Set<string>;
  roundSkipVotes: Set<string>;
  roundExcluded: Set<string>;
  lastReveal: Extract<ServerMessage, { type: 'round_reveal' }> | null;
  lastGameOver: Extract<ServerMessage, { type: 'game_over' }> | null;
  scoresSaved: boolean;
  emptyTimer: NodeJS.Timeout | undefined;
  roundTimer: NodeJS.Timeout | undefined;
  roundEndsAt: number | null;
}

export interface ActiveRoundMedia {
  roomId: string;
  row: MediaRow;
  strippedCache?: Promise<Buffer>;
}

export interface GameManagerOptions {
  db: DB;
  places: () => Places;
  logger?: Pick<FastifyBaseLogger, 'warn' | 'error'>;
  awayMs?: number;
  disconnectTtlMs?: number;
  emptyRoomTtlMs?: number;
}

export class GameManager {
  private readonly db: DB;
  private readonly places: () => Places;
  private readonly logger?: Pick<FastifyBaseLogger, 'warn' | 'error'>;
  private readonly awayMs: number;
  private readonly disconnectTtlMs: number;
  private readonly emptyRoomTtlMs: number;

  private readonly multiRoom: GameRoom;
  private readonly soloRooms = new Map<string, GameRoom>();
  private readonly socketIndex = new Map<WebSocket, { room: GameRoom; player: PlayerSlot }>();
  private readonly multiWatchers = new Set<WebSocket>();
  private readonly activeTokens = new Map<string, ActiveRoundMedia>();

  constructor(opts: GameManagerOptions) {
    this.db = opts.db;
    this.places = opts.places;
    this.logger = opts.logger;
    this.awayMs = opts.awayMs ?? 0;
    this.disconnectTtlMs = opts.disconnectTtlMs ?? DEFAULT_DISCONNECT_TTL_MS;
    this.emptyRoomTtlMs = opts.emptyRoomTtlMs ?? DEFAULT_EMPTY_ROOM_TTL_MS;
    this.multiRoom = this.createRoom('multi', 'multi');
  }

  private createRoom(roomId: string, roomType: RoomType): GameRoom {
    return {
      roomId,
      roomType,
      phase: 'lobby',
      settings: { mode: 'geo_time', rounds: 5, includeVideos: true, roundSeconds: roomType === 'multi' ? 60 : 0 },
      hostId: null,
      players: [],
      usedMediaIds: new Set(),
      deck: [],
      roundIndex: -1,
      roundToken: null,
      roundGuesses: new Map(),
      roundReady: new Set(),
      roundSkipVotes: new Set(),
      roundExcluded: new Set(),
      lastReveal: null,
      lastGameOver: null,
      scoresSaved: false,
      emptyTimer: undefined,
      roundTimer: undefined,
      roundEndsAt: null,
    };
  }

  getLobbySummary(): LobbySummary {
    const connectedCount = this.multiRoom.players.filter((p) => p.connected).length;
    return {
      open: this.multiRoom.players.length > 0 || this.multiRoom.phase !== 'lobby',
      phase: this.multiRoom.phase,
      playerCount: this.multiRoom.players.length,
      connectedCount,
    };
  }

  getRoundMedia(token: string): ActiveRoundMedia | undefined {
    return this.activeTokens.get(token);
  }

  attachSocket(ws: WebSocket): void {
    // A sleeping phone leaves a half-open socket that would block the reveal: drop it.
    let alive = true;
    ws.on('pong', () => {
      alive = true;
    });
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, HEARTBEAT_MS).unref();
    ws.on('message', (data) => {
      try {
        const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        this.handleRawMessage(ws, text);
      } catch (err) {
        this.logger?.error(`game ws message error: ${(err as Error).message}`);
        this.sendError(ws, 'INTERNAL_ERROR', 'erreur interne');
      }
    });
    ws.on('close', () => {
      clearInterval(heartbeat);
      try {
        this.handleDisconnect(ws);
      } catch (err) {
        this.logger?.error(`game ws close error: ${(err as Error).message}`);
      }
    });
    ws.on('error', (err) => {
      this.logger?.warn(`game ws error: ${err.message}`);
    });
  }

  close(): void {
    this.clearRoomTimers(this.multiRoom);
    for (const room of this.soloRooms.values()) this.clearRoomTimers(room);
    for (const ws of this.multiWatchers) {
      try {
        ws.close();
      } catch {
        // ignore close failures during shutdown
      }
    }
    this.multiWatchers.clear();
    for (const ws of this.socketIndex.keys()) {
      try {
        ws.close();
      } catch {
        // ignore close failures during shutdown
      }
    }
    this.socketIndex.clear();
    this.activeTokens.clear();
    this.soloRooms.clear();
  }

  private clearRoomTimers(room: GameRoom): void {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = undefined;
    this.stopRoundTimer(room);
    for (const p of room.players) {
      clearTimeout(p.disconnectTimer);
      p.disconnectTimer = undefined;
    }
  }

  private handleRawMessage(ws: WebSocket, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.sendError(ws, 'INVALID_MESSAGE', 'message JSON invalide');
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      this.sendError(ws, 'INVALID_MESSAGE', 'JSON invalide');
      return;
    }

    const type = msg.type;
    if (typeof type !== 'string') {
      this.sendError(ws, 'INVALID_MESSAGE', 'champ type requis');
      return;
    }

    if (type === 'ping') {
      this.send(ws, { type: 'pong' });
      return;
    }

    if (type === 'watch') {
      this.multiWatchers.add(ws);
      this.send(ws, this.buildRoomState(this.multiRoom));
      return;
    }

    if (type === 'join') {
      this.multiWatchers.delete(ws);
      this.handleJoin(ws, msg);
      return;
    }

    const entry = this.socketIndex.get(ws);
    if (!entry) {
      this.sendError(ws, 'NOT_JOINED', 'rejoignez d’abord une partie');
      return;
    }

    const { room, player } = entry;
    switch (type) {
      case 'update_settings':
        this.handleUpdateSettings(ws, room, player, msg);
        break;
      case 'start_game':
        this.handleStartGame(ws, room, player, msg);
        break;
      case 'submit_guess':
        this.handleSubmitGuess(ws, room, player, msg);
        break;
      case 'ready':
        this.handleReady(ws, room, player);
        break;
      case 'vote_skip':
        this.handleVoteSkip(ws, room, player, msg);
        break;
      case 'continue_without':
        this.handleContinueWithout(ws, room, player, msg);
        break;
      case 'play_again':
        this.handlePlayAgain(ws, room, player);
        break;
      case 'reset_lobby':
        this.handleResetLobby(ws, room, player);
        break;
      case 'leave':
        this.removePlayer(room, player);
        break;
      default:
        this.sendError(ws, 'UNKNOWN_TYPE', `type de message inconnu: ${type}`);
    }
  }

  private handleJoin(ws: WebSocket, msg: Record<string, unknown>): void {
    const existing = this.socketIndex.get(ws);
    const roomKind = msg.room === 'solo' ? 'solo' : 'multi';
    const token = typeof msg.playerToken === 'string' && msg.playerToken ? msg.playerToken : undefined;
    const requestedRoomId = typeof msg.roomId === 'string' && msg.roomId ? msg.roomId : undefined;

    if (existing && token && existing.player.token === token) {
      const sameTarget =
        roomKind === existing.room.roomType && (!requestedRoomId || requestedRoomId === existing.room.roomId);
      if (sameTarget) {
        this.sendJoinedAndCatchup(existing.room, existing.player, ws, true);
        return;
      }
    }

    // Reconnect attempt via playerToken.
    if (token) {
      const targetRoom =
        roomKind === 'solo'
          ? (requestedRoomId ? this.soloRooms.get(requestedRoomId) : this.findSoloRoomByToken(token))
          : this.multiRoom;
      const slot = targetRoom?.players.find((p) => p.token === token);
      if (targetRoom && slot) {
        if (existing && existing.player !== slot) {
          this.removePlayer(existing.room, existing.player);
        }
        clearTimeout(slot.disconnectTimer);
        slot.disconnectTimer = undefined;
        clearTimeout(targetRoom.emptyTimer);
        targetRoom.emptyTimer = undefined;
        if (slot.ws && slot.ws !== ws) {
          this.socketIndex.delete(slot.ws);
          try {
            slot.ws.close();
          } catch {
            // ignore old socket close failure
          }
        }
        slot.ws = ws;
        slot.connected = true;
        if (!targetRoom.hostId || !targetRoom.players.some((p) => p.id === targetRoom.hostId && p.connected)) {
          targetRoom.hostId = slot.id;
        }
        this.socketIndex.set(ws, { room: targetRoom, player: slot });
        this.sendJoinedAndCatchup(targetRoom, slot, ws, true);
        this.broadcastRoomState(targetRoom, ws);
        this.checkProgression(targetRoom);
        return;
      }
    }

    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    if (!name || name.length > 24) {
      this.sendError(ws, 'INVALID_NAME', 'prénom requis (1 à 24 caractères)');
      return;
    }

    const color = typeof msg.color === 'string' ? msg.color : '';
    if (!(PLAYER_COLORS as readonly string[]).includes(color)) {
      this.sendError(ws, 'INVALID_COLOR', 'couleur invalide');
      return;
    }

    if (roomKind === 'multi') {
      const otherWithColor = this.multiRoom.players.some(
        (p) => p.color === color && p !== existing?.player,
      );
      if (otherWithColor) {
        this.sendError(ws, 'COLOR_TAKEN', 'cette couleur est déjà prise');
        return;
      }
      if (existing && existing.room === this.multiRoom && this.multiRoom.phase === 'lobby') {
        existing.player.name = name;
        existing.player.color = color;
        this.sendJoinedAndCatchup(this.multiRoom, existing.player, ws, false);
        this.broadcastRoomState(this.multiRoom, ws);
        return;
      }
    }

    if (existing) {
      this.removePlayer(existing.room, existing.player);
    }

    let room: GameRoom;
    if (roomKind === 'solo') {
      const soloId = `solo:${randomBytes(8).toString('hex')}`;
      room = this.createRoom(soloId, 'solo');
      this.soloRooms.set(soloId, room);
    } else {
      room = this.multiRoom;
      if (room.phase === 'finished' && room.players.every((p) => !p.connected)) {
        this.resetRoomToLobby(room, false);
      }
    }

    clearTimeout(room.emptyTimer);
    room.emptyTimer = undefined;

    const waitingNextRound = room.phase === 'guessing' || room.phase === 'reveal';
    const player: PlayerSlot = {
      id: randomBytes(8).toString('base64url'),
      token: randomBytes(24).toString('base64url'),
      name,
      color,
      connected: true,
      ws,
      score: 0,
      distanceSum: 0,
      distanceCount: 0,
      yearDiffSum: 0,
      yearDiffCount: 0,
      participated: false,
      waitingNextRound,
      disconnectTimer: undefined,
    };

    room.players.push(player);
    if (!room.hostId || !room.players.some((p) => p.id === room.hostId && p.connected)) {
      room.hostId = player.id;
    }
    this.socketIndex.set(ws, { room, player });

    this.sendJoinedAndCatchup(room, player, ws, false);
    this.broadcastRoomState(room, ws);
    // Everyone else left mid-game: move on now instead of waiting for them to expire.
    if (waitingNextRound) this.checkProgression(room);
  }

  private findSoloRoomByToken(token: string): GameRoom | undefined {
    for (const room of this.soloRooms.values()) {
      if (room.players.some((p) => p.token === token)) return room;
    }
    return undefined;
  }

  private sendJoinedAndCatchup(room: GameRoom, player: PlayerSlot, ws: WebSocket, reconnected: boolean): void {
    this.send(ws, {
      type: 'joined',
      roomId: room.roomId,
      roomType: room.roomType,
      playerId: player.id,
      playerToken: player.token,
      reconnected,
      waitingNextRound: player.waitingNextRound,
    });
    this.send(ws, this.buildRoomState(room));

    if (room.phase === 'guessing' && room.roundToken && room.roundIndex >= 0) {
      const media = room.deck[room.roundIndex];
      if (media) {
        this.send(ws, {
          type: 'round_start',
          round: room.roundIndex + 1,
          totalRounds: room.deck.length,
          mode: room.settings.mode,
          kind: media.kind,
          mediaUrl: `/api/game/media/${room.roundToken}`,
          msLeft: this.msLeft(room),
        });
      }
    } else if (room.phase === 'reveal' && room.lastReveal) {
      this.send(ws, room.lastReveal);
    } else if (room.phase === 'finished' && room.lastGameOver) {
      this.send(ws, room.lastGameOver);
    }
  }

  private handleUpdateSettings(
    ws: WebSocket,
    room: GameRoom,
    player: PlayerSlot,
    msg: Record<string, unknown>,
  ): void {
    if (room.hostId !== player.id) {
      this.sendError(ws, 'NOT_HOST', "seul l'hôte peut modifier les réglages");
      return;
    }
    if (room.phase !== 'lobby') {
      this.sendError(ws, 'INVALID_PHASE', 'les réglages ne peuvent être modifiés que dans le salon');
      return;
    }
    const next = this.parseSettings(msg, room.settings);
    if (!next) {
      this.sendError(ws, 'INVALID_SETTINGS', 'réglages invalides');
      return;
    }
    room.settings = next;
    this.broadcastRoomState(room);
  }

  private handleStartGame(
    ws: WebSocket,
    room: GameRoom,
    player: PlayerSlot,
    msg: Record<string, unknown>,
  ): void {
    if (room.hostId !== player.id) {
      this.sendError(ws, 'NOT_HOST', "seul l'hôte peut démarrer la partie");
      return;
    }
    if (room.phase !== 'lobby') {
      this.sendError(ws, 'INVALID_PHASE', 'la partie est déjà en cours');
      return;
    }
    const next = this.parseSettings(msg, room.settings);
    if (!next) {
      this.sendError(ws, 'INVALID_SETTINGS', 'réglages invalides');
      return;
    }
    room.settings = next;

    let deck = drawDeck(this.db, {
      mode: room.settings.mode,
      count: room.settings.rounds,
      includeVideos: room.settings.includeVideos,
      excludeIds: room.usedMediaIds,
    });
    if (deck.length < room.settings.rounds && room.usedMediaIds.size > 0) {
      room.usedMediaIds.clear();
      const totalMaxHome =
        room.settings.mode === 'geo_time'
          ? Math.max(1, Math.floor(room.settings.rounds / 5))
          : room.settings.rounds;
      const homeUsed = deck.filter((r) => r.is_home === 1).length;
      const extra = drawDeck(this.db, {
        mode: room.settings.mode,
        count: room.settings.rounds - deck.length,
        includeVideos: room.settings.includeVideos,
        excludeIds: new Set(deck.map((r) => r.id)),
        maxHome: Math.max(0, totalMaxHome - homeUsed),
      });
      deck = [...deck, ...extra];
    }
    if (deck.length === 0) {
      this.sendError(ws, 'NO_ELIGIBLE_MEDIA', 'aucun média éligible pour ce mode');
      return;
    }

    // Drop disconnected lobby ghosts before starting.
    for (let i = room.players.length - 1; i >= 0; i--) {
      const p = room.players[i]!;
      if (!p.connected) {
        clearTimeout(p.disconnectTimer);
        room.players.splice(i, 1);
      }
    }
    this.resetPlayerStats(room);
    room.deck = deck;
    room.roundIndex = -1;
    room.scoresSaved = false;
    room.lastReveal = null;
    room.lastGameOver = null;

    this.startRound(room, 0);
  }

  private handleSubmitGuess(
    ws: WebSocket,
    room: GameRoom,
    player: PlayerSlot,
    msg: Record<string, unknown>,
  ): void {
    if (room.phase !== 'guessing') {
      this.sendError(ws, 'INVALID_PHASE', 'aucune manche en cours');
      return;
    }
    if (player.waitingNextRound) {
      this.sendError(ws, 'LATE_JOINER', 'vous jouerez à partir de la manche suivante');
      return;
    }
    if (room.roundExcluded.has(player.id)) {
      this.sendError(ws, 'EXCLUDED', 'vous jouerez à partir de la manche suivante');
      return;
    }
    if (room.roundGuesses.has(player.id)) {
      this.sendError(ws, 'ALREADY_SUBMITTED', 'réponse déjà validée pour cette manche');
      return;
    }

    const year = msg.year;
    if (typeof year !== 'number' || !Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
      this.sendError(ws, 'INVALID_GUESS', 'année invalide');
      return;
    }

    let lat: number | null = null;
    let lon: number | null = null;
    if (room.settings.mode === 'geo_time') {
      if (
        typeof msg.lat !== 'number' ||
        typeof msg.lon !== 'number' ||
        !Number.isFinite(msg.lat) ||
        !Number.isFinite(msg.lon) ||
        Math.abs(msg.lat) > 90 ||
        Math.abs(msg.lon) > 180
      ) {
        this.sendError(ws, 'INVALID_GUESS', 'coordonnées invalides');
        return;
      }
      lat = msg.lat;
      lon = msg.lon;
    }

    room.roundGuesses.set(player.id, { lat, lon, year });
    this.broadcast(room, { type: 'player_submitted', playerId: player.id });
    this.checkReveal(room);
  }

  private handleReady(ws: WebSocket, room: GameRoom, player: PlayerSlot): void {
    if (room.phase !== 'reveal') {
      this.sendError(ws, 'INVALID_PHASE', 'pas en phase de révélation');
      return;
    }
    room.roundReady.add(player.id);
    this.broadcast(room, { type: 'player_ready', playerId: player.id });
    this.checkAdvance(room);
  }

  private handleVoteSkip(
    ws: WebSocket,
    room: GameRoom,
    player: PlayerSlot,
    msg: Record<string, unknown>,
  ): void {
    if (room.phase !== 'guessing') {
      this.sendError(ws, 'INVALID_PHASE', 'impossible de voter en dehors de la manche');
      return;
    }
    if (player.waitingNextRound || room.roundExcluded.has(player.id)) {
      this.sendError(ws, 'LATE_JOINER', 'vous jouerez à partir de la manche suivante');
      return;
    }

    const vote = msg.vote === false ? false : true;
    if (vote) room.roundSkipVotes.add(player.id);
    else room.roundSkipVotes.delete(player.id);

    this.broadcast(room, { type: 'skip_vote', playerId: player.id, voted: vote });
    this.broadcastRoomState(room);
    this.checkSkipVote(room);
  }

  private checkSkipVote(room: GameRoom): void {
    if (room.phase !== 'guessing') return;
    const activeConnected = room.players.filter(
      (p) => p.connected && !p.waitingNextRound && !room.roundExcluded.has(p.id),
    );
    if (activeConnected.length > 0 && activeConnected.every((p) => room.roundSkipVotes.has(p.id))) {
      this.performRoundReplacement(room);
    }
  }

  private performRoundReplacement(room: GameRoom): void {
    const homeUsed = room.deck.slice(0, room.roundIndex).filter((r) => r.is_home === 1).length;
    const maxHome = room.settings.mode === 'geo_time' ? Math.max(1, Math.floor(room.deck.length / 5)) : room.deck.length;
    const deckIds = new Set(room.deck.map((r) => r.id));
    const exclude = new Set(room.usedMediaIds);
    for (const id of deckIds) exclude.add(id);

    let replacement = drawReplacement(this.db, {
      mode: room.settings.mode,
      includeVideos: room.settings.includeVideos,
      excludeIds: exclude,
      allowHome: homeUsed < maxHome,
    });
    if (!replacement && room.usedMediaIds.size > 0) {
      replacement = drawReplacement(this.db, {
        mode: room.settings.mode,
        includeVideos: room.settings.includeVideos,
        excludeIds: deckIds,
        allowHome: homeUsed < maxHome,
      });
    }

    if (replacement) {
      room.deck[room.roundIndex] = replacement;
      this.startRound(room, room.roundIndex);
      return;
    }

    room.deck.splice(room.roundIndex, 1);
    if (room.deck.length === 0) {
      this.resetRoomToLobby(room, true);
      this.sendRoomError(room, 'NO_ELIGIBLE_MEDIA', 'aucune autre photo disponible');
    } else if (room.roundIndex < room.deck.length) {
      this.startRound(room, room.roundIndex);
    } else {
      this.finishGame(room);
    }
  }

  private handleContinueWithout(
    ws: WebSocket,
    room: GameRoom,
    player: PlayerSlot,
    msg: Record<string, unknown>,
  ): void {
    if (room.hostId !== player.id) {
      this.sendError(ws, 'NOT_HOST', "seul l'hôte peut continuer sans un joueur");
      return;
    }
    if (room.phase !== 'guessing') {
      this.sendError(ws, 'INVALID_PHASE', 'action disponible uniquement pendant la manche');
      return;
    }

    const targetId = typeof msg.playerId === 'string' ? msg.playerId : '';
    const activeConnected = room.players.filter(
      (p) => p.connected && !p.waitingNextRound && !room.roundExcluded.has(p.id),
    );
    const target = activeConnected.find((p) => p.id === targetId);
    if (!target || target.id === player.id || room.roundGuesses.has(target.id)) {
      this.sendError(ws, 'INVALID_TARGET', 'joueur introuvable ou déjà validé');
      return;
    }

    const others = activeConnected.filter((p) => p.id !== target.id);
    if (others.length === 0 || !others.every((p) => room.roundGuesses.has(p.id))) {
      this.sendError(ws, 'PLAYERS_STILL_GUESSING', "tous les autres joueurs doivent d'abord valider");
      return;
    }

    room.roundExcluded.add(target.id);
    room.roundSkipVotes.delete(target.id);
    this.broadcastRoomState(room);
    this.checkReveal(room);
  }

  private handlePlayAgain(ws: WebSocket, room: GameRoom, player: PlayerSlot): void {
    if (room.hostId !== player.id) {
      this.sendError(ws, 'NOT_HOST', "seul l'hôte peut relancer une partie");
      return;
    }
    if (room.phase !== 'finished') {
      this.sendError(ws, 'INVALID_PHASE', 'la partie est encore en cours');
      return;
    }
    this.resetRoomToLobby(room, true);
  }

  private handleResetLobby(ws: WebSocket, room: GameRoom, player: PlayerSlot): void {
    if (room.hostId !== player.id) {
      this.sendError(ws, 'NOT_HOST', "seul l'hôte peut réinitialiser le salon");
      return;
    }
    this.resetRoomToLobby(room, true);
  }

  private handleDisconnect(ws: WebSocket): void {
    this.multiWatchers.delete(ws);
    const entry = this.socketIndex.get(ws);
    if (!entry) return;
    this.socketIndex.delete(ws);

    const { room, player } = entry;
    if (player.ws !== ws) return;

    player.ws = null;
    clearTimeout(player.disconnectTimer);
    const playing =
      (room.phase === 'guessing' || room.phase === 'reveal') &&
      !player.waitingNextRound &&
      !room.roundExcluded.has(player.id);
    if (playing && this.awayMs > 0) {
      player.disconnectTimer = setTimeout(() => this.markDisconnected(room, player), this.awayMs).unref();
      this.broadcastRoomState(room);
      return;
    }
    this.markDisconnected(room, player);
  }

  /** From here on the game goes on without them; their place is kept for a few minutes. */
  private markDisconnected(room: GameRoom, player: PlayerSlot): void {
    player.connected = false;
    player.disconnectTimer = setTimeout(() => {
      if (player.connected) return;
      const idx = room.players.indexOf(player);
      if (idx !== -1) {
        room.players.splice(idx, 1);
        if (room.hostId === player.id) this.reassignHost(room);
        if (room.players.length === 0) {
          this.resetEmptyRoom(room);
          return;
        }
        this.broadcastRoomState(room);
        this.checkProgression(room);
      }
    }, this.disconnectTtlMs).unref();

    if (room.hostId === player.id) this.reassignHost(room);

    if (room.players.every((p) => !p.connected)) {
      this.scheduleEmptyRoomReset(room);
      return;
    }

    this.broadcastRoomState(room);
    this.checkProgression(room);
  }

  /** Frees the slot; the socket stays open so the client can watch or join again. */
  private removePlayer(room: GameRoom, player: PlayerSlot): void {
    clearTimeout(player.disconnectTimer);
    player.disconnectTimer = undefined;
    const ws = player.ws;
    player.ws = null;
    player.connected = false;
    if (ws) this.socketIndex.delete(ws);

    const idx = room.players.indexOf(player);
    if (idx !== -1) room.players.splice(idx, 1);
    if (room.hostId === player.id) this.reassignHost(room);

    if (room.players.length === 0 || (room.roomType === 'solo' && room.players.every((p) => !p.connected))) {
      this.resetEmptyRoom(room);
      return;
    }

    if (room.players.every((p) => !p.connected)) {
      this.scheduleEmptyRoomReset(room);
      return;
    }

    this.broadcastRoomState(room);
    this.checkProgression(room);
  }

  private scheduleEmptyRoomReset(room: GameRoom): void {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = setTimeout(() => {
      if (!room.players.every((p) => !p.connected)) return;
      this.resetEmptyRoom(room);
    }, this.emptyRoomTtlMs).unref();
  }

  private resetEmptyRoom(room: GameRoom): void {
    this.invalidateRoundToken(room);
    if (room.roomType === 'solo') {
      this.clearRoomTimers(room);
      this.soloRooms.delete(room.roomId);
    } else {
      this.resetRoomToLobby(room, false);
      room.usedMediaIds.clear();
    }
  }

  private checkProgression(room: GameRoom): void {
    if (room.phase === 'guessing') {
      this.checkReveal(room);
      this.checkSkipVote(room);
    } else if (room.phase === 'reveal') {
      this.checkAdvance(room);
    }
  }

  private advanceOrFinish(room: GameRoom): void {
    if (room.roundIndex + 1 < room.deck.length) {
      this.startRound(room, room.roundIndex + 1);
    } else {
      this.finishGame(room);
    }
  }

  private reassignHost(room: GameRoom): void {
    const next = room.players.find((p) => p.connected);
    room.hostId = next ? next.id : null;
  }

  private startRound(room: GameRoom, index: number): void {
    this.invalidateRoundToken(room);
    room.roundIndex = index;
    room.phase = 'guessing';
    room.roundGuesses.clear();
    room.roundReady.clear();
    room.roundSkipVotes.clear();
    room.roundExcluded.clear();
    room.lastReveal = null;

    for (const p of room.players) {
      p.waitingNextRound = false;
      p.participated = true;
    }

    const media = room.deck[index]!;
    room.usedMediaIds.add(media.id);
    const token = randomBytes(24).toString('base64url');
    this.activeTokens.set(token, { roomId: room.roomId, row: media });
    room.roundToken = token;
    this.startRoundTimer(room);

    this.broadcastRoomState(room);
    this.broadcast(room, {
      type: 'round_start',
      round: index + 1,
      totalRounds: room.deck.length,
      mode: room.settings.mode,
      kind: media.kind,
      mediaUrl: `/api/game/media/${token}`,
      msLeft: this.msLeft(room),
    });
  }

  private startRoundTimer(room: GameRoom): void {
    this.stopRoundTimer(room);
    const ms = room.settings.roundSeconds * 1000;
    if (ms === 0) return;
    room.roundEndsAt = Date.now() + ms;
    room.roundTimer = setTimeout(() => {
      if (room.phase === 'guessing') this.revealRound(room);
    }, ms + ROUND_GRACE_MS).unref();
  }

  private stopRoundTimer(room: GameRoom): void {
    clearTimeout(room.roundTimer);
    room.roundTimer = undefined;
    room.roundEndsAt = null;
  }

  private msLeft(room: GameRoom): number | null {
    return room.roundEndsAt === null ? null : Math.max(0, room.roundEndsAt - Date.now());
  }

  private checkReveal(room: GameRoom): void {
    if (room.phase !== 'guessing') return;
    const connected = room.players.filter((p) => p.connected);
    if (connected.length === 0) return;
    const activeConnected = connected.filter((p) => !p.waitingNextRound && !room.roundExcluded.has(p.id));
    if (activeConnected.length === 0) {
      if (room.roundExcluded.size > 0) this.revealRound(room);
      else this.advanceOrFinish(room);
      return;
    }
    if (activeConnected.every((p) => room.roundGuesses.has(p.id))) {
      this.revealRound(room);
    }
  }

  private revealRound(room: GameRoom): void {
    const media = room.deck[room.roundIndex];
    if (!media || !room.roundToken) return;

    this.stopRoundTimer(room);
    room.phase = 'reveal';
    room.roundReady.clear();
    const actualYear = parseTakenYear(media.taken_at)!;

    let placeName: string | null = null;
    if (media.place_city || media.place_country) {
      placeName = [media.place_city, media.place_country].filter(Boolean).join(', ');
    } else if (media.source_kind !== 'nas' && media.lat !== null && media.lon !== null) {
      const looked = this.places().lookup(media.lat, media.lon);
      placeName = [looked.city, looked.country].filter(Boolean).join(', ') || null;
    }

    const answer: RoundAnswer = {
      lat: media.lat,
      lon: media.lon,
      year: actualYear,
      takenAt: media.taken_at!,
      placeName,
      eventName: media.event_name,
      cameraModel: media.camera_model,
    };

    const results: RoundPlayerResult[] = [];
    for (const p of room.players) {
      if (p.waitingNextRound) continue;
      const guess = room.roundGuesses.get(p.id) ?? null;
      const scored = scoreRound({
        mode: room.settings.mode,
        guess,
        actual: { lat: media.lat, lon: media.lon, year: actualYear },
      });
      p.score += scored.roundScore;
      if (scored.distanceKm !== null) {
        p.distanceSum += scored.distanceKm;
        p.distanceCount++;
      }
      if (scored.yearDiff !== null) {
        p.yearDiffSum += scored.yearDiff;
        p.yearDiffCount++;
      }
      results.push({
        playerId: p.id,
        name: p.name,
        color: p.color,
        guess,
        distanceKm: scored.distanceKm !== null ? Math.round(scored.distanceKm * 10) / 10 : null,
        yearDiff: scored.yearDiff,
        placeScore: scored.placeScore,
        yearScore: scored.yearScore,
        roundScore: scored.roundScore,
        totalScore: p.score,
      });
    }

    const revealMsg: Extract<ServerMessage, { type: 'round_reveal' }> = {
      type: 'round_reveal',
      round: room.roundIndex + 1,
      totalRounds: room.deck.length,
      mode: room.settings.mode,
      kind: media.kind,
      mediaUrl: `/api/game/media/${room.roundToken}`,
      answer,
      results,
    };
    room.lastReveal = revealMsg;

    this.broadcastRoomState(room);
    this.broadcast(room, revealMsg);
  }

  private checkAdvance(room: GameRoom): void {
    if (room.phase !== 'reveal') return;
    const connected = room.players.filter((p) => p.connected);
    if (connected.length === 0) return;
    const activeConnected = connected.filter((p) => !p.waitingNextRound && !room.roundExcluded.has(p.id));
    if (activeConnected.length === 0 || activeConnected.every((p) => room.roundReady.has(p.id))) {
      this.advanceOrFinish(room);
    }
  }

  private finishGame(room: GameRoom): void {
    this.invalidateRoundToken(room);
    room.phase = 'finished';
    room.lastReveal = null;

    const participants = room.players.filter(
      (p) => p.participated || !p.waitingNextRound || p.distanceCount > 0 || p.yearDiffCount > 0,
    );
    const sorted = [...participants].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

    const standings: PlayerStanding[] = [];
    let currentRank = 1;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i]!;
      if (i > 0 && p.score < sorted[i - 1]!.score) currentRank = i + 1;
      standings.push({
        rank: currentRank,
        playerId: p.id,
        name: p.name,
        color: p.color,
        totalScore: p.score,
        avgDistanceKm: p.distanceCount > 0 ? Math.round((p.distanceSum / p.distanceCount) * 10) / 10 : null,
        avgYearDiff: p.yearDiffCount > 0 ? Math.round((p.yearDiffSum / p.yearDiffCount) * 10) / 10 : null,
      });
    }

    if (!room.scoresSaved && room.deck.length > 0) {
      room.scoresSaved = true;
      const playedAt = new Date().toISOString();
      this.db.transaction(() => {
        for (const s of standings) {
          saveGameScore(this.db, {
            playerName: s.name,
            mode: room.settings.mode,
            rounds: room.deck.length,
            totalScore: s.totalScore,
            avgDistanceKm: s.avgDistanceKm,
            avgYearDiff: s.avgYearDiff,
            playedAt,
          });
        }
      })();
    }

    const msg: Extract<ServerMessage, { type: 'game_over' }> = {
      type: 'game_over',
      mode: room.settings.mode,
      rounds: room.deck.length,
      standings,
    };
    room.lastGameOver = msg;

    this.broadcastRoomState(room);
    this.broadcast(room, msg);
  }

  private resetRoomToLobby(room: GameRoom, keepConnectedPlayers: boolean): void {
    this.invalidateRoundToken(room);
    clearTimeout(room.emptyTimer);
    room.emptyTimer = undefined;
    room.phase = 'lobby';
    room.deck = [];
    room.roundIndex = -1;
    room.roundGuesses.clear();
    room.roundReady.clear();
    room.roundSkipVotes.clear();
    room.roundExcluded.clear();
    room.lastReveal = null;
    room.lastGameOver = null;
    room.scoresSaved = false;

    for (let i = room.players.length - 1; i >= 0; i--) {
      const p = room.players[i]!;
      clearTimeout(p.disconnectTimer);
      p.disconnectTimer = undefined;
      if (!keepConnectedPlayers || !p.ws) {
        room.players.splice(i, 1);
      }
    }
    this.resetPlayerStats(room);
    if (!room.players.some((p) => p.id === room.hostId && p.connected)) {
      this.reassignHost(room);
    }
    if (keepConnectedPlayers) this.broadcastRoomState(room);
  }

  private resetPlayerStats(room: GameRoom): void {
    for (const p of room.players) {
      p.score = 0;
      p.distanceSum = 0;
      p.distanceCount = 0;
      p.yearDiffSum = 0;
      p.yearDiffCount = 0;
      p.participated = false;
      p.waitingNextRound = false;
    }
  }

  private invalidateRoundToken(room: GameRoom): void {
    this.stopRoundTimer(room);
    if (room.roundToken) {
      this.activeTokens.delete(room.roundToken);
      room.roundToken = null;
    }
  }

  private parseSettings(msg: Record<string, unknown>, base: GameSettings): GameSettings | null {
    let mode: GameMode = base.mode;
    if (msg.mode !== undefined) {
      if (msg.mode !== 'geo_time' && msg.mode !== 'time_only') return null;
      mode = msg.mode;
    }
    let rounds = base.rounds;
    if (msg.rounds !== undefined) {
      if (typeof msg.rounds !== 'number' || !Number.isInteger(msg.rounds) || msg.rounds < 1 || msg.rounds > 20) {
        return null;
      }
      rounds = msg.rounds;
    }
    let includeVideos = base.includeVideos;
    if (msg.includeVideos !== undefined) {
      if (typeof msg.includeVideos !== 'boolean') return null;
      includeVideos = msg.includeVideos;
    }
    let roundSeconds = base.roundSeconds;
    if (msg.roundSeconds !== undefined) {
      if (
        typeof msg.roundSeconds !== 'number' ||
        !Number.isInteger(msg.roundSeconds) ||
        msg.roundSeconds < 0 ||
        msg.roundSeconds > 600
      ) {
        return null;
      }
      roundSeconds = msg.roundSeconds;
    }
    return { mode, rounds, includeVideos, roundSeconds };
  }

  private getYearRange(): YearRange {
    const rows = this.db
      .prepare(`SELECT DISTINCT substr(taken_at, 1, 4) AS yr FROM media WHERE ${ELIGIBLE_SQL}`)
      .all() as Array<{ yr: string }>;
    const years = rows.map((r) => parseTakenYear(r.yr)).filter((y) => y !== null);
    if (years.length === 0) {
      const now = new Date().getFullYear();
      return { min: now, max: now };
    }
    return { min: Math.min(...years), max: Math.max(...years) };
  }

  private buildRoomState(room: GameRoom): Extract<ServerMessage, { type: 'room_state' }> {
    const taken = new Set(room.players.map((p) => p.color));
    const players: PublicPlayer[] = room.players.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      isHost: p.id === room.hostId,
      connected: p.connected,
      away: p.connected && !p.ws,
      score: p.score,
      submitted: room.roundGuesses.has(p.id),
      ready: room.roundReady.has(p.id),
      votedSkip: room.roundSkipVotes.has(p.id),
      excluded: room.roundExcluded.has(p.id),
      waitingNextRound: p.waitingNextRound,
    }));
    return {
      type: 'room_state',
      roomId: room.roomId,
      roomType: room.roomType,
      phase: room.phase,
      hostId: room.hostId,
      settings: { ...room.settings },
      round: room.roundIndex >= 0 ? room.roundIndex + 1 : 0,
      totalRounds: room.deck.length,
      yearRange: this.getYearRange(),
      players,
      availableColors: PLAYER_COLORS.filter((c) => !taken.has(c)),
    };
  }

  private broadcastRoomState(room: GameRoom, exceptWs?: WebSocket): void {
    const state = this.buildRoomState(room);
    this.broadcast(room, state, exceptWs);
    if (room.roomType === 'multi') {
      const payload = JSON.stringify(state);
      for (const ws of this.multiWatchers) {
        if (ws !== exceptWs && ws.readyState === 1) {
          try {
            ws.send(payload);
          } catch (err) {
            this.logger?.warn(`game ws watcher send error: ${(err as Error).message}`);
          }
        }
      }
    }
  }

  private sendRoomError(room: GameRoom, code: string, message: string): void {
    this.broadcast(room, { type: 'error', code, message });
  }

  private broadcast(room: GameRoom, msg: ServerMessage, exceptWs?: WebSocket): void {
    const payload = JSON.stringify(msg);
    for (const p of room.players) {
      if (p.connected && p.ws && p.ws !== exceptWs && p.ws.readyState === 1) {
        try {
          p.ws.send(payload);
        } catch (err) {
          this.logger?.warn(`game ws broadcast error: ${(err as Error).message}`);
        }
      }
    }
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      this.logger?.warn(`game ws send error: ${(err as Error).message}`);
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.send(ws, { type: 'error', code, message });
  }
}
