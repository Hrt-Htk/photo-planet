-- External read-only library metadata and game leaderboard.
ALTER TABLE media ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'upload' CHECK (source_kind IN ('upload', 'nas'));
ALTER TABLE media ADD COLUMN event_name TEXT;
ALTER TABLE media ADD COLUMN event_key TEXT;
ALTER TABLE media ADD COLUMN place_city TEXT;
ALTER TABLE media ADD COLUMN place_country TEXT;
ALTER TABLE media ADD COLUMN place_region TEXT;
ALTER TABLE media ADD COLUMN is_home INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN game_eligible INTEGER NOT NULL DEFAULT 1;
ALTER TABLE media ADD COLUMN camera_model TEXT;

CREATE INDEX media_original_path ON media (original_path);
CREATE INDEX media_game_deck ON media (game_eligible, kind, event_key);

CREATE TABLE game_scores (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  player_name     TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('geo_time', 'time_only')),
  rounds          INTEGER NOT NULL,
  total_score     INTEGER NOT NULL,
  avg_distance_km REAL,
  avg_year_diff   REAL,
  played_at       TEXT NOT NULL
);
