// ---------------------------------------------------------------------------
// Starfall — achievements catalog and evaluation.
//
// This module is the single source of truth for achievements: the catalog
// (ids, names, tiers, unlock conditions) lives here on the server, and the
// client renders whatever `getAchievements` returns. That keeps the rules
// authoritative — the client can never forge an unlock, because no action
// accepts an achievement id from the caller; unlocks are derived only from
// validated rows in the `scores` table.
//
// Every achievement is a threshold on one metric from PlayerStats, which is
// computed from the player's full run history. Because evaluation always
// runs over the whole history, achievements unlock retroactively: runs
// saved before this feature existed count immediately on first sync.
// Metrics are all "best ever" or cumulative totals, so they never decrease
// and an unlocked achievement can never become locked again; sync also
// unions in persisted unlock rows, so even a metric definition change
// (e.g. daily runs leaving Classic records in migration 0007) can never
// re-lock an earned achievement.
//
// Daily decision (migration 0007): daily runs count toward lifetime
// totals and achievements — they are real, validated play — but they
// do not count as Classic for difficulty records: best/games by
// difficulty, the difficulty mask and Well Rounded consider standard
// runs only.
//
// Statistics are materialized per player (player_stats table, migration
// 0006) and maintained incrementally by applyRunToStats below, so sync
// reads one stats row instead of scanning the run history. The SQL
// aggregate remains as the reconciliation reference: verifyPlayerStats
// proves the materialized row equals it and repairs any drift.
// ---------------------------------------------------------------------------

import { sql, type SQL } from "drizzle-orm";

export type DifficultyId = "calm" | "classic" | "blitz";

/** Blitz pays double points; the other modes pay face value. */
export const SCORE_MULTIPLIER: Record<DifficultyId, number> = {
  calm: 1,
  classic: 1,
  blitz: 2,
};

/** The fields of a saved run that achievement metrics are computed from. */
export interface RunRow {
  score: number;
  starsCaught: number;
  bestCombo: number;
  durationSec: number;
  difficulty: DifficultyId;
  levelReached: number;
  cometsCaught: number;
  starsMissed: number;
  shardsHit: number;
  powerupsCollected: number;
  /** Daily runs count lifetime/achievements, not difficulty records. */
  mode?: "standard" | "daily";
}

/**
 * Everything the catalog measures. "Best" fields are the best single run;
 * "total" fields are lifetime cumulative. All values start at 0.
 */
export interface PlayerStats {
  games: number;
  totalCaught: number;
  totalComets: number;
  totalPowerups: number;
  totalDurationSec: number;
  bestScore: number;
  bestBlitzScore: number;
  bestCombo: number;
  maxCaughtInRun: number;
  maxCometsInRun: number;
  maxPowerupsInRun: number;
  longestRunSec: number;
  longestCalmSec: number;
  highestLevel: number;
  /** Best accuracy % among runs with ≥20 catches (0 if none qualify). */
  bestAccuracy: number;
  /** Best accuracy % among runs with ≥15 catches (0 if none qualify). */
  bestAccuracy15: number;
  /** Most catches in a run that never touched a shard. */
  untouchableCaught: number;
  /** Best end-of-run grade as a rank: D=0, C=1, B=2, A=3, S=4. */
  bestGradeRank: number;
  /** How many of the three difficulties have at least one finished run. */
  difficultiesPlayed: number;
}

export type MetricKey = keyof PlayerStats;
export type Tier = "bronze" | "silver" | "gold" | "platinum";
/** How the client formats current/target progress values. */
export type ProgressFormat = "number" | "time" | "percent" | "grade";

export interface AchievementDef {
  id: string;
  name: string;
  description: string;
  category: string;
  tier: Tier;
  /** Decorative glyph shown in the medallion (matches the game's icon set). */
  glyph: string;
  metric: MetricKey;
  target: number;
  format: ProgressFormat;
}

const def = (
  id: string,
  name: string,
  description: string,
  category: string,
  tier: Tier,
  glyph: string,
  metric: MetricKey,
  target: number,
  format: ProgressFormat = "number",
): AchievementDef => ({
  id,
  name,
  description,
  category,
  tier,
  glyph,
  metric,
  target,
  format,
});

/**
 * The catalog: 35 achievements in 10 categories, tiered bronze → platinum.
 * Order matters — the client groups by category in first-appearance order
 * and lists each category's tiers easiest-first.
 */
export const ACHIEVEMENTS: AchievementDef[] = [
  // --- Score: best single run, any mode ---
  def("score-250", "First Light", "Score 250 points in a single run.", "Score", "bronze", "★", "bestScore", 250),
  def("score-750", "Bright Spark", "Score 750 points in a single run.", "Score", "silver", "★", "bestScore", 750),
  def("score-1500", "Star Shower", "Score 1,500 points in a single run.", "Score", "gold", "★", "bestScore", 1500),
  def("score-3000", "Supernova", "Score 3,000 points in a single run.", "Score", "platinum", "★", "bestScore", 3000),

  // --- Streak: best combo in a single run (×5 multiplier starts at 32) ---
  def("streak-10", "In the Groove", "Catch 10 in a row without a miss or shard touch.", "Streaks", "bronze", "✦", "bestCombo", 10),
  def("streak-20", "Hot Streak", "Catch 20 in a row without a miss or shard touch.", "Streaks", "silver", "✦", "bestCombo", 20),
  def("streak-32", "Maximum Multiplier", "Reach a 32 streak and the ×5 multiplier.", "Streaks", "gold", "✦", "bestCombo", 32),
  def("streak-50", "Unbroken", "Catch 50 in a row without a miss or shard touch.", "Streaks", "platinum", "✦", "bestCombo", 50),

  // --- Catches in a single run ---
  def("catch-25", "Star Catcher", "Catch 25 stars and comets in one run.", "Catches", "bronze", "◎", "maxCaughtInRun", 25),
  def("catch-60", "Constellation", "Catch 60 stars and comets in one run.", "Catches", "silver", "◎", "maxCaughtInRun", 60),
  def("catch-120", "Galaxy Harvest", "Catch 120 stars and comets in one run.", "Catches", "gold", "◎", "maxCaughtInRun", 120),

  // --- Comets in a single run ---
  def("comet-5", "Comet Chaser", "Catch 5 comets in one run.", "Comets", "bronze", "☄", "maxCometsInRun", 5),
  def("comet-15", "Comet Storm", "Catch 15 comets in one run.", "Comets", "gold", "☄", "maxCometsInRun", 15),

  // --- Survival: longest single run ---
  def("survive-60", "One Minute Aloft", "Survive 1:00 in a single run.", "Survival", "bronze", "◷", "longestRunSec", 60, "time"),
  def("survive-120", "Endurance", "Survive 2:00 in a single run.", "Survival", "silver", "◷", "longestRunSec", 120, "time"),
  def("survive-240", "Marathon Sky", "Survive 4:00 in a single run.", "Survival", "gold", "◷", "longestRunSec", 240, "time"),

  // --- Levels ---
  def("level-5", "Climbing", "Reach level 5 in a single run.", "Levels", "silver", "◆", "highestLevel", 5),
  def("level-10", "Stratosphere", "Reach level 10 in a single run.", "Levels", "gold", "◆", "highestLevel", 10),

  // --- Accuracy & clean runs ---
  def("accuracy-90", "Sharp Eyes", "Finish a run with at least 90% accuracy and 20+ catches.", "Accuracy", "silver", "⌖", "bestAccuracy", 90, "percent"),
  def("accuracy-100", "Flawless Aim", "Finish a run with 100% accuracy and 15+ catches.", "Accuracy", "gold", "⌖", "bestAccuracy15", 100, "percent"),
  def("untouchable-20", "Untouchable", "Catch 20 in a run without touching a shard.", "Accuracy", "silver", "⛨", "untouchableCaught", 20),

  // --- Grades (rank targets: A=3, S=4) ---
  def("grade-a", "Honor Roll", "Earn an A grade or better.", "Grades", "silver", "A", "bestGradeRank", 3, "grade"),
  def("grade-s", "Stellar", "Earn an S grade.", "Grades", "platinum", "S", "bestGradeRank", 4, "grade"),

  // --- Modes ---
  def("modes-all", "Well Rounded", "Finish a run in Calm, Classic, and Blitz.", "Modes", "bronze", "◐", "difficultiesPlayed", 3),
  def("blitz-2000", "Lightning Round", "Score 2,000 points in a single Blitz run.", "Modes", "gold", "◐", "bestBlitzScore", 2000),
  def("calm-180", "Zen Master", "Survive 3:00 in a single Calm run.", "Modes", "silver", "◐", "longestCalmSec", 180, "time"),

  // --- Power-ups ---
  def("powerup-5-run", "Fully Loaded", "Collect 5 power-ups in one run.", "Power-ups", "silver", "∩", "maxPowerupsInRun", 5),
  def("powerup-50-total", "Power Collector", "Collect 50 power-ups across all runs.", "Power-ups", "gold", "∩", "totalPowerups", 50),

  // --- Lifetime ---
  def("first-game", "First Fall", "Finish your first run.", "Lifetime", "bronze", "☾", "games", 1),
  def("games-10", "Regular", "Finish 10 runs.", "Lifetime", "bronze", "☾", "games", 10),
  def("games-50", "Devotee", "Finish 50 runs.", "Lifetime", "silver", "☾", "games", 50),
  def("total-caught-500", "Star Hoarder", "Catch 500 stars and comets across all runs.", "Lifetime", "silver", "☾", "totalCaught", 500),
  def("total-caught-2500", "Vault of Stars", "Catch 2,500 stars and comets across all runs.", "Lifetime", "gold", "☾", "totalCaught", 2500),
  def("total-comets-100", "Comet Collector", "Catch 100 comets across all runs.", "Lifetime", "gold", "☾", "totalComets", 100),
  def("total-time-1800", "Half Hour in the Sky", "Spend 30:00 total aloft across all runs.", "Lifetime", "silver", "☾", "totalDurationSec", 1800, "time"),
];

/**
 * Star accuracy %: stars caught / (stars caught + stars missed).
 * Comets are bonus-only and excluded from both sides — counting them
 * as catches (the old definition) inflated accuracy for comet-heavy
 * runs. `caught` is total catches including comets.
 */
export function accuracyPercent(
  caught: number,
  missedStars: number,
  cometsCaught = 0,
): number {
  const stars = Math.max(0, caught - cometsCaught);
  const total = stars + missedStars;
  if (total === 0) return 100;
  return Math.round((stars / total) * 100);
}

/**
 * End-of-run grade rank (D=0 … S=4). This mirrors `gradeForRun` in
 * client/src/game/logic.ts — same formula, same thresholds — so a grade
 * achievement unlocks exactly when the game-over panel would show that
 * grade. Keep the two in sync if grading is ever retuned.
 */
export function gradeRankForRun(run: RunRow): number {
  const normalised = run.score / SCORE_MULTIPLIER[run.difficulty];
  const accuracy = accuracyPercent(run.starsCaught, run.starsMissed, run.cometsCaught);
  const points =
    normalised / 12 + accuracy * 0.55 + Math.min(run.bestCombo, 40) * 1.4;
  if (points >= 190) return 4; // S
  if (points >= 135) return 3; // A
  if (points >= 85) return 2; // B
  if (points >= 45) return 1; // C
  return 0; // D
}

/**
 * Folds the full run history into the metrics the catalog measures.
 * Pure and order-independent.
 *
 * This is the reference implementation — the readable definition of what
 * each metric means. Production sync does NOT call it: it runs the single
 * SQL aggregate below (STATS_AGGREGATE_SQL) so no run rows are loaded
 * into the action at all. The two are kept honest against each other by
 * tests that feed identical histories (including randomised ones) to
 * both and require identical PlayerStats and identical unlock sets.
 */
export function computeStats(runs: RunRow[]): PlayerStats {
  const stats: PlayerStats = {
    games: runs.length,
    totalCaught: 0,
    totalComets: 0,
    totalPowerups: 0,
    totalDurationSec: 0,
    bestScore: 0,
    bestBlitzScore: 0,
    bestCombo: 0,
    maxCaughtInRun: 0,
    maxCometsInRun: 0,
    maxPowerupsInRun: 0,
    longestRunSec: 0,
    longestCalmSec: 0,
    highestLevel: 0,
    bestAccuracy: 0,
    bestAccuracy15: 0,
    untouchableCaught: 0,
    bestGradeRank: 0,
    difficultiesPlayed: 0,
  };
  const difficulties = new Set<DifficultyId>();
  for (const run of runs) {
    if (run.mode !== "daily") difficulties.add(run.difficulty);
    stats.totalCaught += run.starsCaught;
    stats.totalComets += run.cometsCaught;
    stats.totalPowerups += run.powerupsCollected;
    stats.totalDurationSec += run.durationSec;
    stats.bestScore = Math.max(stats.bestScore, run.score);
    if (run.difficulty === "blitz") {
      stats.bestBlitzScore = Math.max(stats.bestBlitzScore, run.score);
    }
    if (run.difficulty === "calm") {
      stats.longestCalmSec = Math.max(stats.longestCalmSec, run.durationSec);
    }
    stats.bestCombo = Math.max(stats.bestCombo, run.bestCombo);
    stats.maxCaughtInRun = Math.max(stats.maxCaughtInRun, run.starsCaught);
    stats.maxCometsInRun = Math.max(stats.maxCometsInRun, run.cometsCaught);
    stats.maxPowerupsInRun = Math.max(
      stats.maxPowerupsInRun,
      run.powerupsCollected,
    );
    stats.longestRunSec = Math.max(stats.longestRunSec, run.durationSec);
    stats.highestLevel = Math.max(stats.highestLevel, run.levelReached);
    // Accuracy achievements require a minimum sample so a 1-catch run at
    // "100%" can't unlock them; non-qualifying runs don't move progress.
    const accuracy = accuracyPercent(run.starsCaught, run.starsMissed, run.cometsCaught);
    if (run.starsCaught >= 20) {
      stats.bestAccuracy = Math.max(stats.bestAccuracy, accuracy);
    }
    if (run.starsCaught >= 15) {
      stats.bestAccuracy15 = Math.max(stats.bestAccuracy15, accuracy);
    }
    if (run.shardsHit === 0) {
      stats.untouchableCaught = Math.max(
        stats.untouchableCaught,
        run.starsCaught,
      );
    }
    stats.bestGradeRank = Math.max(stats.bestGradeRank, gradeRankForRun(run));
  }
  stats.difficultiesPlayed = difficulties.size;
  return stats;
}


/** Bit for a difficulty in the materialized difficulty mask. */
export function difficultyBit(difficulty: DifficultyId): number {
  return difficulty === "calm" ? 1 : difficulty === "classic" ? 2 : 4;
}

/** How many difficulties a mask represents. */
export function difficultiesInMask(mask: number): number {
  return [1, 2, 4].filter((bit) => (mask & bit) !== 0).length;
}

/**
 * Incrementally folds one finished run into materialized stats. This is
 * the write path for player_stats: recordScore applies it (in SQL form,
 * atomically with the run insert) and uses this pure form to predict
 * which achievements the run unlocks. It must stay exactly equivalent
 * to computeStats over the full history — the tests feed random
 * histories through both and require identical results.
 */
export function applyRunToStats(
  stats: PlayerStats,
  difficultyMask: number,
  run: RunRow,
): { stats: PlayerStats; difficultyMask: number } {
  const mask =
    run.mode === "daily"
      ? difficultyMask
      : difficultyMask | difficultyBit(run.difficulty);
  const accuracy = accuracyPercent(run.starsCaught, run.starsMissed, run.cometsCaught);
  return {
    difficultyMask: mask,
    stats: {
      games: stats.games + 1,
      totalCaught: stats.totalCaught + run.starsCaught,
      totalComets: stats.totalComets + run.cometsCaught,
      totalPowerups: stats.totalPowerups + run.powerupsCollected,
      totalDurationSec: stats.totalDurationSec + run.durationSec,
      bestScore: Math.max(stats.bestScore, run.score),
      bestBlitzScore:
        run.difficulty === "blitz"
          ? Math.max(stats.bestBlitzScore, run.score)
          : stats.bestBlitzScore,
      bestCombo: Math.max(stats.bestCombo, run.bestCombo),
      maxCaughtInRun: Math.max(stats.maxCaughtInRun, run.starsCaught),
      maxCometsInRun: Math.max(stats.maxCometsInRun, run.cometsCaught),
      maxPowerupsInRun: Math.max(stats.maxPowerupsInRun, run.powerupsCollected),
      longestRunSec: Math.max(stats.longestRunSec, run.durationSec),
      longestCalmSec:
        run.difficulty === "calm"
          ? Math.max(stats.longestCalmSec, run.durationSec)
          : stats.longestCalmSec,
      highestLevel: Math.max(stats.highestLevel, run.levelReached),
      bestAccuracy:
        run.starsCaught >= 20
          ? Math.max(stats.bestAccuracy, accuracy)
          : stats.bestAccuracy,
      bestAccuracy15:
        run.starsCaught >= 15
          ? Math.max(stats.bestAccuracy15, accuracy)
          : stats.bestAccuracy15,
      untouchableCaught:
        run.shardsHit === 0
          ? Math.max(stats.untouchableCaught, run.starsCaught)
          : stats.untouchableCaught,
      bestGradeRank: Math.max(stats.bestGradeRank, gradeRankForRun(run)),
      difficultiesPlayed: difficultiesInMask(mask),
    },
  };
}

/** Zeroed stats for a player with no finished runs. */
export function emptyPlayerStats(): PlayerStats {
  return {
    games: 0,
    totalCaught: 0,
    totalComets: 0,
    totalPowerups: 0,
    totalDurationSec: 0,
    bestScore: 0,
    bestBlitzScore: 0,
    bestCombo: 0,
    maxCaughtInRun: 0,
    maxCometsInRun: 0,
    maxPowerupsInRun: 0,
    longestRunSec: 0,
    longestCalmSec: 0,
    highestLevel: 0,
    bestAccuracy: 0,
    bestAccuracy15: 0,
    untouchableCaught: 0,
    bestGradeRank: 0,
    difficultiesPlayed: 0,
  };
}

/** Names of metric fields that differ between two stats snapshots. */
export function diffPlayerStats(a: PlayerStats, b: PlayerStats): string[] {
  return (Object.keys(a) as MetricKey[]).filter((key) => a[key] !== b[key]);
}

export interface EvaluatedAchievement extends AchievementDef {
  /** Current metric value, capped at the target for display. */
  current: number;
  unlocked: boolean;
}

/** Evaluates every catalog entry against a stats snapshot. */
export function evaluateAchievements(stats: PlayerStats): EvaluatedAchievement[] {
  return ACHIEVEMENTS.map((achievement) => {
    const value = stats[achievement.metric];
    return {
      ...achievement,
      current: Math.min(value, achievement.target),
      unlocked: value >= achievement.target,
    };
  });
}

// ---------------------------------------------------------------------------
// Scalable evaluation: materialized stats, SQL aggregate reference,
// and true unlock dates.
//
// The original sync loaded every saved run into memory and folded it with
// computeStats on every getAchievements / recordScore call. That is fine
// for dozens of runs and wasteful for tens of thousands. The queries below
// push the work into SQLite:
//
//  * STATS_AGGREGATE_SQL computes all 20 metrics in ONE aggregate query —
//    the database scans its own table and returns a single row; no run
//    rows ever reach the action. Sums/maxes/count-distinct map directly;
//    the two derived metrics (accuracy, grade rank) are expressed with
//    the exact same formulas computeStats uses, including rounding.
//  * earliestUnlockSql(def) finds the created_at of the earliest run that
//    first satisfied one achievement, so unlock dates are the true date
//    the threshold was crossed — for cumulative metrics, the run whose
//    running total crossed it (window sum), not the first-sync date.
//    It runs only for newly unlocked achievements and once for legacy
//    rows awaiting date correction (see schema.ts `dateCorrected`), so
//    steady-state syncs issue no per-achievement queries at all.
//
// Targets interpolated into these strings come only from the internal
// catalog above (validated integers), never from caller input.
// ---------------------------------------------------------------------------

/** Accuracy % of one row, mirroring accuracyPercent() exactly. */
const ACCURACY_SQL =
  "case when (stars_caught - comets_caught) + stars_missed = 0 then 100 " +
  "else round((stars_caught - comets_caught) * 100.0 / " +
  "((stars_caught - comets_caught) + stars_missed)) end";

/** Grade rank of one row, mirroring gradeRankForRun() exactly. */
const GRADE_RANK_SQL = `case
  when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
       + (${ACCURACY_SQL}) * 0.55 + min(best_combo, 40) * 1.4 >= 190 then 4
  when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
       + (${ACCURACY_SQL}) * 0.55 + min(best_combo, 40) * 1.4 >= 135 then 3
  when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
       + (${ACCURACY_SQL}) * 0.55 + min(best_combo, 40) * 1.4 >= 85 then 2
  when score * 1.0 / (case difficulty when 'blitz' then 2 else 1 end) / 12.0
       + (${ACCURACY_SQL}) * 0.55 + min(best_combo, 40) * 1.4 >= 45 then 1
  else 0 end`;

/** One row of STATS_AGGREGATE_SQL; every field already coalesced to 0. */
export interface StatsAggregateRow {
  games: number;
  totalCaught: number;
  totalComets: number;
  totalPowerups: number;
  totalDurationSec: number;
  bestScore: number;
  bestBlitzScore: number;
  bestCombo: number;
  maxCaughtInRun: number;
  maxCometsInRun: number;
  maxPowerupsInRun: number;
  longestRunSec: number;
  longestCalmSec: number;
  highestLevel: number;
  bestAccuracy: number;
  bestAccuracy15: number;
  untouchableCaught: number;
  bestGradeRank: number;
  difficultiesPlayed: number;
}

/**
 * All 20 catalog metrics in a single aggregate query over `scores`.
 * Conditional maxes use `max(case when … then … end)`; accuracy metrics
 * keep their minimum-catch qualifiers; grade rank is the max of the
 * per-row rank expression. Must stay metric-for-metric identical to
 * computeStats — the equivalence tests enforce that.
 */
const STATS_AGGREGATE_COLUMNS = `
  count(*) as games,
  coalesce(sum(stars_caught), 0) as totalCaught,
  coalesce(sum(comets_caught), 0) as totalComets,
  coalesce(sum(powerups_collected), 0) as totalPowerups,
  coalesce(sum(duration_sec), 0) as totalDurationSec,
  coalesce(max(score), 0) as bestScore,
  coalesce(max(case when difficulty = 'blitz' then score end), 0) as bestBlitzScore,
  coalesce(max(best_combo), 0) as bestCombo,
  coalesce(max(stars_caught), 0) as maxCaughtInRun,
  coalesce(max(comets_caught), 0) as maxCometsInRun,
  coalesce(max(powerups_collected), 0) as maxPowerupsInRun,
  coalesce(max(duration_sec), 0) as longestRunSec,
  coalesce(max(case when difficulty = 'calm' then duration_sec end), 0) as longestCalmSec,
  coalesce(max(level_reached), 0) as highestLevel,
  coalesce(max(case when stars_caught >= 20 then (${ACCURACY_SQL}) end), 0) as bestAccuracy,
  coalesce(max(case when stars_caught >= 15 then (${ACCURACY_SQL}) end), 0) as bestAccuracy15,
  coalesce(max(case when shards_hit = 0 then stars_caught end), 0) as untouchableCaught,
  coalesce(max(${GRADE_RANK_SQL}), 0) as bestGradeRank,
  count(distinct case when mode = 'standard' then difficulty end) as difficultiesPlayed`;

export const STATS_AGGREGATE_SQL = `select ${STATS_AGGREGATE_COLUMNS} from scores`;

/** Extra aggregates the scores panel needs, materialized alongside. */
export interface MaterializedAggregateRow extends StatsAggregateRow {
  difficultyMask: number;
  totalScore: number;
  bestCalm: number;
  bestClassic: number;
  bestBlitz: number;
  gamesCalm: number;
  gamesClassic: number;
  gamesBlitz: number;
  bestDaily: number;
  gamesDaily: number;
}

const MATERIALIZED_EXTRA_COLUMNS = `
  coalesce(max(case when mode = 'standard' and difficulty = 'calm' then 1 else 0 end), 0)
    + 2 * coalesce(max(case when mode = 'standard' and difficulty = 'classic' then 1 else 0 end), 0)
    + 4 * coalesce(max(case when mode = 'standard' and difficulty = 'blitz' then 1 else 0 end), 0)
    as difficultyMask,
  coalesce(sum(score), 0) as totalScore,
  coalesce(max(case when mode = 'standard' and difficulty = 'calm' then score end), 0) as bestCalm,
  coalesce(max(case when mode = 'standard' and difficulty = 'classic' then score end), 0) as bestClassic,
  coalesce(max(case when mode = 'standard' and difficulty = 'blitz' then score end), 0) as bestBlitz,
  coalesce(sum(case when mode = 'standard' and difficulty = 'calm' then 1 else 0 end), 0) as gamesCalm,
  coalesce(sum(case when mode = 'standard' and difficulty = 'classic' then 1 else 0 end), 0) as gamesClassic,
  coalesce(sum(case when mode = 'standard' and difficulty = 'blitz' then 1 else 0 end), 0) as gamesBlitz,
  coalesce(max(case when mode = 'daily' then score end), 0) as bestDaily,
  coalesce(sum(case when mode = 'daily' then 1 else 0 end), 0) as gamesDaily`;

/**
 * Every materialized field for one player in a single aggregate query.
 * This is the backfill/reconciliation reference — steady-state syncs
 * read the player_stats row and never run it.
 */
export function materializedAggregateSql(playerKey: string): SQL {
  return sql`select ${sql.raw(STATS_AGGREGATE_COLUMNS)}, ${sql.raw(MATERIALIZED_EXTRA_COLUMNS)} from scores where player_key = ${playerKey}`;
}

/** Maps the aggregate row to PlayerStats (defensive about nulls/floats). */
export function statsFromAggregateRow(
  row: StatsAggregateRow | undefined,
): PlayerStats {
  const n = (v: number | null | undefined) => Math.round(v ?? 0);
  return {
    games: n(row?.games),
    totalCaught: n(row?.totalCaught),
    totalComets: n(row?.totalComets),
    totalPowerups: n(row?.totalPowerups),
    totalDurationSec: n(row?.totalDurationSec),
    bestScore: n(row?.bestScore),
    bestBlitzScore: n(row?.bestBlitzScore),
    bestCombo: n(row?.bestCombo),
    maxCaughtInRun: n(row?.maxCaughtInRun),
    maxCometsInRun: n(row?.maxCometsInRun),
    maxPowerupsInRun: n(row?.maxPowerupsInRun),
    longestRunSec: n(row?.longestRunSec),
    longestCalmSec: n(row?.longestCalmSec),
    highestLevel: n(row?.highestLevel),
    bestAccuracy: n(row?.bestAccuracy),
    bestAccuracy15: n(row?.bestAccuracy15),
    untouchableCaught: n(row?.untouchableCaught),
    bestGradeRank: n(row?.bestGradeRank),
    difficultiesPlayed: n(row?.difficultiesPlayed),
  };
}

/** Cumulative metrics: threshold crossed by a running total over runs. */
const CUMULATIVE_COLUMNS: Partial<Record<MetricKey, string>> = {
  totalCaught: "stars_caught",
  totalComets: "comets_caught",
  totalPowerups: "powerups_collected",
  totalDurationSec: "duration_sec",
};

/** Best-single-run metrics: first run whose own value reaches the target. */
function bestRunCondition(metric: MetricKey, target: number): string | null {
  switch (metric) {
    case "bestScore":
      return `score >= ${target}`;
    case "bestBlitzScore":
      return `difficulty = 'blitz' and score >= ${target}`;
    case "bestCombo":
      return `best_combo >= ${target}`;
    case "maxCaughtInRun":
      return `stars_caught >= ${target}`;
    case "maxCometsInRun":
      return `comets_caught >= ${target}`;
    case "maxPowerupsInRun":
      return `powerups_collected >= ${target}`;
    case "longestRunSec":
      return `duration_sec >= ${target}`;
    case "longestCalmSec":
      return `difficulty = 'calm' and duration_sec >= ${target}`;
    case "highestLevel":
      return `level_reached >= ${target}`;
    case "bestAccuracy":
      return `stars_caught >= 20 and (${ACCURACY_SQL}) >= ${target}`;
    case "bestAccuracy15":
      return `stars_caught >= 15 and (${ACCURACY_SQL}) >= ${target}`;
    case "untouchableCaught":
      return `shards_hit = 0 and stars_caught >= ${target}`;
    case "bestGradeRank":
      return `(${GRADE_RANK_SQL}) >= ${target}`;
    default:
      return null;
  }
}

/**
 * SQL returning one row `{ unlockedAt }`: the created_at (epoch ms) of
 * the earliest saved run that first satisfied this achievement, or null
 * if no run has. Runs are ordered by id (insertion order = finish
 * order), which is also the order cumulative totals accumulate in.
 */
export function earliestUnlockSql(
  definition: AchievementDef,
  playerKey: string,
): SQL {
  const { metric, target } = definition;
  if (!Number.isInteger(target) || target < 0) {
    throw new Error(`Invalid achievement target for ${definition.id}`);
  }
  const cumulative = CUMULATIVE_COLUMNS[metric];
  if (cumulative) {
    // The run whose running total first reaches the target.
    return sql`select created_at as unlockedAt from (
        select id, created_at,
               sum(${sql.raw(cumulative)}) over (order by id) as running
        from scores where player_key = ${playerKey}
      ) where running >= ${target} order by id asc limit 1`;
  }
  if (metric === "games") {
    // The Nth finished run.
    return sql`select created_at as unlockedAt from scores
            where player_key = ${playerKey}
            order by id asc limit 1 offset ${target - 1}`;
  }
  if (metric === "difficultiesPlayed") {
    // When the Nth distinct difficulty was first played: take each
    // difficulty's first run, order those, pick the Nth.
    return sql`select first_at as unlockedAt from (
        select min(created_at) as first_at from scores
        where player_key = ${playerKey} and mode = 'standard'
        group by difficulty
      ) order by first_at asc limit 1 offset ${target - 1}`;
  }
  const condition = bestRunCondition(metric, target);
  if (!condition) throw new Error(`No unlock-date rule for metric ${metric}`);
  return sql`select min(created_at) as unlockedAt from scores
             where player_key = ${playerKey} and ${sql.raw(condition)}`;
}
