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

export type PlayerColor = (typeof PLAYER_COLORS)[number];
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

export interface YearRange {
  min: number;
  max: number;
}

export interface GameScoreRow {
  id: number;
  player_name: string;
  mode: GameMode;
  rounds: number;
  total_score: number;
  avg_distance_km: number | null;
  avg_year_diff: number | null;
  played_at: string;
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
  | {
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
    }
  | {
      type: 'round_start';
      round: number;
      totalRounds: number;
      mode: GameMode;
      kind: 'photo' | 'video';
      mediaUrl: string;
      /** Time left to answer, or null without a limit. */
      msLeft: number | null;
    }
  | {
      type: 'player_submitted';
      playerId: string;
    }
  | {
      type: 'skip_vote';
      playerId: string;
      voted: boolean;
    }
  | {
      type: 'round_reveal';
      round: number;
      totalRounds: number;
      mode: GameMode;
      kind: 'photo' | 'video';
      mediaUrl: string;
      answer: RoundAnswer;
      results: RoundPlayerResult[];
    }
  | {
      type: 'player_ready';
      playerId: string;
    }
  | {
      type: 'game_over';
      mode: GameMode;
      rounds: number;
      standings: PlayerStanding[];
    }
  | {
      type: 'pong';
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };
