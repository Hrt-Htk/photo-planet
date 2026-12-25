export const PLAYER_COLORS = [
  '#ff5d6c',
  '#79c8ff',
  '#ffd69a',
  '#62ad4f',
  '#e38aff',
  '#ff9f43',
  '#4deeea',
  '#ff7eb6',
] as const;

export const COLOR_LABELS: Record<string, string> = {
  '#ff5d6c': 'Corail',
  '#79c8ff': 'Ciel',
  '#ffd69a': 'Soleil',
  '#62ad4f': 'Vert',
  '#e38aff': 'Lavande',
  '#ff9f43': 'Mandarine',
  '#4deeea': 'Turquoise',
  '#ff7eb6': 'Rose',
};

export type GameMode = 'geo_time' | 'time_only';
export type RoomType = 'multi' | 'solo';
export type GamePhase = 'lobby' | 'guessing' | 'reveal' | 'finished';

export interface GameSettings {
  mode: GameMode;
  rounds: number;
  includeVideos: boolean;
  /** Seconds to answer each round; 0 = no limit. */
  roundSeconds: number;
}

export interface YearRange {
  min: number;
  max: number;
}

export interface PublicPlayer {
  id: string;
  name: string;
  color: string;
  isHost: boolean;
  connected: boolean;
  /** Still counted as connected, but their connection dropped: the game waits a little. */
  away: boolean;
  score: number;
  submitted: boolean;
  ready: boolean;
  votedSkip: boolean;
  excluded: boolean;
  waitingNextRound: boolean;
}

export interface PlayerGuess {
  lat: number | null;
  lon: number | null;
  year: number;
}

export interface RoundAnswer {
  lat: number | null;
  lon: number | null;
  year: number;
  takenAt: string;
  placeName: string | null;
  eventName: string | null;
  cameraModel: string | null;
}

export interface RoundPlayerResult {
  playerId: string;
  name: string;
  color: string;
  guess: PlayerGuess | null;
  distanceKm: number | null;
  yearDiff: number | null;
  placeScore: number;
  yearScore: number;
  roundScore: number;
  totalScore: number;
}

export interface PlayerStanding {
  rank: number;
  playerId: string;
  name: string;
  color: string;
  totalScore: number;
  avgDistanceKm: number | null;
  avgYearDiff: number | null;
}

export interface GameScore {
  id: number;
  playerName: string;
  mode: GameMode;
  rounds: number;
  totalScore: number;
  avgDistanceKm: number | null;
  avgYearDiff: number | null;
  playedAt: string;
}

export interface LobbySummary {
  open: boolean;
  phase: GamePhase;
  playerCount: number;
  connectedCount: number;
}

export type RoomStateMessage = {
  type: 'room_state';
  roomId: string;
  roomType: RoomType;
  phase: GamePhase;
  hostId: string | null;
  settings: GameSettings;
  round: number;
  totalRounds: number;
  yearRange: YearRange;
  players: PublicPlayer[];
  availableColors: string[];
};

export type RoundStartMessage = {
  type: 'round_start';
  round: number;
  totalRounds: number;
  mode: GameMode;
  kind: 'photo' | 'video';
  mediaUrl: string;
  /** Time left to answer, or null without a limit. */
  msLeft: number | null;
};

export type RoundRevealMessage = {
  type: 'round_reveal';
  round: number;
  totalRounds: number;
  mode: GameMode;
  kind: 'photo' | 'video';
  mediaUrl: string;
  answer: RoundAnswer;
  results: RoundPlayerResult[];
};

export type GameOverMessage = {
  type: 'game_over';
  mode: GameMode;
  rounds: number;
  standings: PlayerStanding[];
};

export type ServerMessage =
  | {
      type: 'joined';
      roomId: string;
      roomType: RoomType;
      playerId: string;
      playerToken: string;
      reconnected: boolean;
      waitingNextRound: boolean;
    }
  | RoomStateMessage
  | RoundStartMessage
  | { type: 'player_submitted'; playerId: string }
  | { type: 'skip_vote'; playerId: string; voted: boolean }
  | RoundRevealMessage
  | { type: 'player_ready'; playerId: string }
  | GameOverMessage
  | { type: 'pong' }
  | { type: 'error'; code: string; message: string };

const MONTHS_SHORT_FR = [
  'janv.',
  'févr.',
  'mars',
  'avr.',
  'mai',
  'juin',
  'juil.',
  'août',
  'sept.',
  'oct.',
  'nov.',
  'déc.',
];

/** Format wall-clock ISO/EXIF date string without timezone shift. */
export function formatTakenDateFr(takenAt: string): string {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(takenAt.trim());
  if (!m) return takenAt;
  const year = m[1]!;
  const month = m[2] ? Number(m[2]) : 0;
  const day = m[3] ? Number(m[3]) : 0;
  if (month >= 1 && month <= 12) {
    const mLabel = MONTHS_SHORT_FR[month - 1]!;
    return day > 0 ? `${day} ${mLabel} ${year}` : `${mLabel} ${year}`;
  }
  return year;
}
