ALTER TABLE scores ADD COLUMN player_key TEXT NOT NULL DEFAULT 'legacy-owner';
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN player_name TEXT;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN player_is_owner INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN mode TEXT NOT NULL DEFAULT 'standard';
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN challenge_date TEXT;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN condition_id TEXT;
--> statement-breakpoint
CREATE TABLE achievements_new (
  player_key TEXT NOT NULL DEFAULT 'legacy-owner',
  achievement_id TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL,
  date_corrected INTEGER NOT NULL DEFAULT 0,
  unlocked_elapsed_ms INTEGER,
  unlocked_run_id INTEGER,
  unlock_precision TEXT NOT NULL DEFAULT 'run',
  PRIMARY KEY (player_key, achievement_id)
);
--> statement-breakpoint
INSERT INTO achievements_new (
  player_key, achievement_id, unlocked_at, date_corrected, unlock_precision
)
SELECT 'legacy-owner', achievement_id, unlocked_at, date_corrected, 'run'
FROM achievements;
--> statement-breakpoint
DROP TABLE achievements;
--> statement-breakpoint
ALTER TABLE achievements_new RENAME TO achievements;
--> statement-breakpoint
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
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO player_stats (
  player_key, player_name, player_is_owner, games, total_caught, total_comets,
  total_powerups, total_duration_sec, best_score, best_blitz_score, best_combo,
  max_caught_in_run, max_comets_in_run, max_powerups_in_run, longest_run_sec,
  longest_calm_sec, highest_level, best_accuracy, best_accuracy15,
  untouchable_caught, best_grade_rank, difficulties_played, difficulty_mask,
  total_score, best_calm, best_classic, best_blitz, games_calm, games_classic,
  games_blitz, updated_at
)
SELECT
  player_key,
  max(player_name),
  coalesce(max(player_is_owner), 0),
  count(*),
  coalesce(sum(stars_caught), 0),
  coalesce(sum(comets_caught), 0),
  coalesce(sum(powerups_collected), 0),
  coalesce(sum(duration_sec), 0),
  coalesce(max(score), 0),
  coalesce(max(case when difficulty = 'blitz' then score end), 0),
  coalesce(max(best_combo), 0),
  coalesce(max(stars_caught), 0),
  coalesce(max(comets_caught), 0),
  coalesce(max(powerups_collected), 0),
  coalesce(max(duration_sec), 0),
  coalesce(max(case when difficulty = 'calm' then duration_sec end), 0),
  coalesce(max(level_reached), 0),
  coalesce(max(case when stars_caught >= 20 then (
    case when stars_caught + stars_missed = 0 then 100
    else round(stars_caught * 100.0 / (stars_caught + stars_missed)) end
  ) end), 0),
  coalesce(max(case when stars_caught >= 15 then (
    case when stars_caught + stars_missed = 0 then 100
    else round(stars_caught * 100.0 / (stars_caught + stars_missed)) end
  ) end), 0),
  coalesce(max(case when shards_hit = 0 then stars_caught end), 0),
  coalesce(max(case
    when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
      + (case when stars_caught + stars_missed = 0 then 100
         else round(stars_caught * 100.0 / (stars_caught + stars_missed)) end) * 0.55
      + min(best_combo, 40) * 1.4 >= 190 then 4
    when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
      + (case when stars_caught + stars_missed = 0 then 100
         else round(stars_caught * 100.0 / (stars_caught + stars_missed)) end) * 0.55
      + min(best_combo, 40) * 1.4 >= 135 then 3
    when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
      + (case when stars_caught + stars_missed = 0 then 100
         else round(stars_caught * 100.0 / (stars_caught + stars_missed)) end) * 0.55
      + min(best_combo, 40) * 1.4 >= 85 then 2
    when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
      + (case when stars_caught + stars_missed = 0 then 100
         else round(stars_caught * 100.0 / (stars_caught + stars_missed)) end) * 0.55
      + min(best_combo, 40) * 1.4 >= 45 then 1
    else 0 end), 0),
  count(distinct difficulty),
  coalesce(max(case when difficulty = 'calm' then 1 else 0 end), 0)
    + 2 * coalesce(max(case when difficulty = 'classic' then 1 else 0 end), 0)
    + 4 * coalesce(max(case when difficulty = 'blitz' then 1 else 0 end), 0),
  coalesce(sum(score), 0),
  coalesce(max(case when difficulty = 'calm' then score end), 0),
  coalesce(max(case when difficulty = 'classic' then score end), 0),
  coalesce(max(case when difficulty = 'blitz' then score end), 0),
  coalesce(sum(case when difficulty = 'calm' then 1 else 0 end), 0),
  coalesce(sum(case when difficulty = 'classic' then 1 else 0 end), 0),
  coalesce(sum(case when difficulty = 'blitz' then 1 else 0 end), 0),
  coalesce(max(created_at), 0)
FROM scores
GROUP BY player_key;
--> statement-breakpoint
CREATE INDEX scores_player_id_idx ON scores (player_key, id DESC);
--> statement-breakpoint
CREATE INDEX scores_leaderboard_idx ON scores (score DESC, best_combo DESC, created_at ASC, id ASC);
--> statement-breakpoint
CREATE INDEX scores_difficulty_leaderboard_idx ON scores (difficulty, score DESC, best_combo DESC, created_at ASC, id ASC);
--> statement-breakpoint
CREATE INDEX scores_daily_leaderboard_idx ON scores (challenge_date, score DESC, best_combo DESC, created_at ASC, id ASC);
--> statement-breakpoint
CREATE INDEX scores_player_daily_idx ON scores (player_key, challenge_date, id DESC);
