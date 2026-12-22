import type { DB } from '../db.js';
import type { GameMode, GameScore, GameScoreRow } from './types.js';

export interface SaveScoreInput {
  playerName: string;
  mode: GameMode;
  rounds: number;
  totalScore: number;
  avgDistanceKm: number | null;
  avgYearDiff: number | null;
  playedAt?: string;
}

function toGameScore(row: GameScoreRow): GameScore {
  return {
    id: row.id,
    playerName: row.player_name,
    mode: row.mode,
    rounds: row.rounds,
    totalScore: row.total_score,
    avgDistanceKm: row.avg_distance_km,
    avgYearDiff: row.avg_year_diff,
    playedAt: row.played_at,
  };
}

export function saveGameScore(db: DB, input: SaveScoreInput): GameScore {
  const playedAt = input.playedAt ?? new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO game_scores (player_name, mode, rounds, total_score, avg_distance_km, avg_year_diff, played_at)
       VALUES (@playerName, @mode, @rounds, @totalScore, @avgDistanceKm, @avgYearDiff, @playedAt)`,
    )
    .run({
      playerName: input.playerName,
      mode: input.mode,
      rounds: input.rounds,
      totalScore: Math.round(input.totalScore),
      avgDistanceKm: input.avgDistanceKm,
      avgYearDiff: input.avgYearDiff,
      playedAt,
    });
  const row = db.prepare('SELECT * FROM game_scores WHERE id = ?').get(info.lastInsertRowid) as GameScoreRow;
  return toGameScore(row);
}

export function listGameScores(db: DB, opts: { mode?: GameMode; limit?: number } = {}): GameScore[] {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
  const rows = (
    opts.mode
      ? db
          .prepare('SELECT * FROM game_scores WHERE mode = ? ORDER BY total_score DESC, played_at DESC LIMIT ?')
          .all(opts.mode, limit)
      : db.prepare('SELECT * FROM game_scores ORDER BY total_score DESC, played_at DESC LIMIT ?').all(limit)
  ) as GameScoreRow[];
  return rows.map(toGameScore);
}
