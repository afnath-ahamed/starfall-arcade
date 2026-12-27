-- Starfall initial schema for Cloudflare D1 (SQLite).
--
-- This is the final shape of the original game's tables (scores,
-- achievements, player_stats, run_sessions) with all of their
-- indexes, created in one migration because the Cloudflare database
-- starts empty. Timestamps are Unix epoch milliseconds; booleans
-- are 0/1 integers — exactly as the Drizzle schema in
-- src/server/schema.ts describes.

CREATE TABLE scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  score INTEGER NOT NULL,
  stars_caught INTEGER NOT NULL,
  best_combo INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL,
  difficulty TEXT NOT NULL DEFAULT 'classic',
  level_reached INTEGER NOT NULL DEFAULT 1,
  comets_caught INTEGER NOT NULL DEFAULT 0,
  stars_missed INTEGER NOT NULL DEFAULT 0,
  shards_hit INTEGER NOT NULL DEFAULT 0,
  powerups_collected INTEGER NOT NULL DEFAULT 0,
  player_key TEXT NOT NULL DEFAULT 'anonymous',
  player_name TEXT,
  player_is_owner INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'standard',
  challenge_date TEXT,
  condition_id TEXT,
  hearts_lost INTEGER NOT NULL DEFAULT 0,
  shield_blocks INTEGER NOT NULL DEFAULT 0,
  invulnerable_blocks INTEGER NOT NULL DEFAULT 0,
  hearts_gained INTEGER NOT NULL DEFAULT 0,
  full_heart_bonuses INTEGER NOT NULL DEFAULT 0,
  run_session_id TEXT,
  idempotency_key TEXT,
  ranked_daily INTEGER NOT NULL DEFAULT 1,
  verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX scores_run_session_unique
  ON scores (run_session_id) WHERE run_session_id IS NOT NULL;
CREATE UNIQUE INDEX scores_idempotency_unique
  ON scores (player_key, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX scores_player_id_idx ON scores (player_key, id DESC);
CREATE INDEX scores_leaderboard_idx
  ON scores (score DESC, best_combo DESC, created_at ASC, id ASC);
CREATE INDEX scores_difficulty_leaderboard_idx
  ON scores (difficulty, score DESC, best_combo DESC, created_at ASC, id ASC);
CREATE INDEX scores_daily_leaderboard_idx
  ON scores (challenge_date, score DESC, best_combo DESC, created_at ASC, id ASC);
CREATE INDEX scores_player_daily_idx
  ON scores (player_key, challenge_date, id DESC);
CREATE INDEX scores_mode_difficulty_board_idx
  ON scores (mode, difficulty, score DESC, best_combo DESC, created_at ASC, id ASC);
CREATE INDEX scores_daily_ranked_board_idx
  ON scores (mode, challenge_date, ranked_daily, score DESC, best_combo DESC, created_at ASC, id ASC);
CREATE INDEX scores_player_mode_id_idx
  ON scores (player_key, mode, id DESC);

CREATE TABLE achievements (
  player_key TEXT NOT NULL DEFAULT 'anonymous',
  achievement_id TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL,
  date_corrected INTEGER NOT NULL DEFAULT 0,
  unlocked_elapsed_ms INTEGER,
  unlocked_run_id INTEGER,
  unlock_precision TEXT NOT NULL DEFAULT 'run',
  PRIMARY KEY (player_key, achievement_id)
);

CREATE TABLE player_stats (
  player_key TEXT PRIMARY KEY NOT NULL,
  player_name TEXT,
  player_is_owner INTEGER NOT NULL DEFAULT 0,
  games INTEGER NOT NULL DEFAULT 0,
  total_caught INTEGER NOT NULL DEFAULT 0,
  total_comets INTEGER NOT NULL DEFAULT 0,
  total_powerups INTEGER NOT NULL DEFAULT 0,
  total_duration_sec INTEGER NOT NULL DEFAULT 0,
  best_score INTEGER NOT NULL DEFAULT 0,
  best_blitz_score INTEGER NOT NULL DEFAULT 0,
  best_combo INTEGER NOT NULL DEFAULT 0,
  max_caught_in_run INTEGER NOT NULL DEFAULT 0,
  max_comets_in_run INTEGER NOT NULL DEFAULT 0,
  max_powerups_in_run INTEGER NOT NULL DEFAULT 0,
  longest_run_sec INTEGER NOT NULL DEFAULT 0,
  longest_calm_sec INTEGER NOT NULL DEFAULT 0,
  highest_level INTEGER NOT NULL DEFAULT 0,
  best_accuracy INTEGER NOT NULL DEFAULT 0,
  best_accuracy15 INTEGER NOT NULL DEFAULT 0,
  untouchable_caught INTEGER NOT NULL DEFAULT 0,
  best_grade_rank INTEGER NOT NULL DEFAULT 0,
  difficulties_played INTEGER NOT NULL DEFAULT 0,
  difficulty_mask INTEGER NOT NULL DEFAULT 0,
  total_score INTEGER NOT NULL DEFAULT 0,
  best_calm INTEGER NOT NULL DEFAULT 0,
  best_classic INTEGER NOT NULL DEFAULT 0,
  best_blitz INTEGER NOT NULL DEFAULT 0,
  games_calm INTEGER NOT NULL DEFAULT 0,
  games_classic INTEGER NOT NULL DEFAULT 0,
  games_blitz INTEGER NOT NULL DEFAULT 0,
  best_daily INTEGER NOT NULL DEFAULT 0,
  games_daily INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE run_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  player_key TEXT NOT NULL,
  player_name TEXT,
  player_is_owner INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'standard',
  difficulty TEXT NOT NULL DEFAULT 'classic',
  challenge_date TEXT,
  condition_id TEXT,
  seed INTEGER,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  ranked INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  score_id INTEGER,
  idempotency_key TEXT,
  payload_hash TEXT,
  result_json TEXT
);

CREATE INDEX run_sessions_player_started_idx
  ON run_sessions (player_key, started_at DESC);
CREATE INDEX run_sessions_player_daily_idx
  ON run_sessions (player_key, mode, challenge_date);
