ALTER TABLE scores ADD COLUMN hearts_lost INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN shield_blocks INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN invulnerable_blocks INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN hearts_gained INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN full_heart_bonuses INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN run_session_id TEXT;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN idempotency_key TEXT;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN ranked_daily INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX scores_run_session_unique ON scores (run_session_id) WHERE run_session_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX scores_idempotency_unique ON scores (player_key, idempotency_key) WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX run_sessions_player_started_idx ON run_sessions (player_key, started_at DESC);
--> statement-breakpoint
CREATE INDEX run_sessions_player_daily_idx ON run_sessions (player_key, mode, challenge_date);
--> statement-breakpoint
ALTER TABLE player_stats ADD COLUMN best_daily INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE player_stats ADD COLUMN games_daily INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE player_stats SET
  best_calm = coalesce((SELECT max(score) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard' AND difficulty = 'calm'), 0),
  best_classic = coalesce((SELECT max(score) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard' AND difficulty = 'classic'), 0),
  best_blitz = coalesce((SELECT max(score) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard' AND difficulty = 'blitz'), 0),
  games_calm = (SELECT count(*) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard' AND difficulty = 'calm'),
  games_classic = (SELECT count(*) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard' AND difficulty = 'classic'),
  games_blitz = (SELECT count(*) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard' AND difficulty = 'blitz'),
  best_daily = coalesce((SELECT max(score) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'daily'), 0),
  games_daily = (SELECT count(*) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'daily'),
  difficulty_mask =
    coalesce((SELECT max(case when difficulty = 'calm' then 1 else 0 end) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard'), 0)
    + 2 * coalesce((SELECT max(case when difficulty = 'classic' then 1 else 0 end) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard'), 0)
    + 4 * coalesce((SELECT max(case when difficulty = 'blitz' then 1 else 0 end) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard'), 0),
  difficulties_played = (SELECT count(distinct difficulty) FROM scores WHERE scores.player_key = player_stats.player_key AND mode = 'standard');
--> statement-breakpoint
CREATE INDEX scores_mode_difficulty_board_idx ON scores (mode, difficulty, score DESC, best_combo DESC, created_at ASC, id ASC);
--> statement-breakpoint
CREATE INDEX scores_daily_ranked_board_idx ON scores (mode, challenge_date, ranked_daily, score DESC, best_combo DESC, created_at ASC, id ASC);
--> statement-breakpoint
CREATE INDEX scores_player_mode_id_idx ON scores (player_key, mode, id DESC);
