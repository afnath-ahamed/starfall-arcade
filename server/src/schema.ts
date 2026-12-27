import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per finished Starfall run.
//
// `starsCaught` is the total number of scoring catches (golden stars +
// comets); `cometsCaught` is the comet subset of that total. Keeping the
// total in the original column preserves the meaning of runs saved before
// the detail columns existed (migration 0003), which default to Classic.
//
// Player identity is derived server-side from `ctx.viewer` (never from
// client input) so a shared Space credits runs to the right person.
// Runs saved before identity existed carry the `legacy-owner` sentinel
// and are claimed by the owner on their first action after migration
// 0006. Daily-challenge runs carry `mode = 'daily'` plus the
// Asia/Colombo challenge date and condition bound to their run
// session; they are separated from ordinary Classic records (best,
// board, games-by-difficulty) but still count toward lifetime totals
// and achievements. Runs saved from migration 0007 onward reference
// the single-use run session that authorized them (`runSessionId`,
// unique) and the client's idempotency key, and carry the heart-
// accounting counters server validation closes on. `verified = 1`
// marks session-authorized, validation-passing runs; older rows are
// preserved as-is with verified = 0. `rankedDaily = 1` marks the
// first started daily attempt of a day — the one that ranks.
export const scores = sqliteTable("scores", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  score: integer("score").notNull(),
  starsCaught: integer("stars_caught").notNull(),
  bestCombo: integer("best_combo").notNull(),
  durationSec: integer("duration_sec").notNull(),
  difficulty: text("difficulty", { enum: ["calm", "classic", "blitz"] })
    .notNull()
    .default("classic"),
  levelReached: integer("level_reached").notNull().default(1),
  cometsCaught: integer("comets_caught").notNull().default(0),
  starsMissed: integer("stars_missed").notNull().default(0),
  shardsHit: integer("shards_hit").notNull().default(0),
  powerupsCollected: integer("powerups_collected").notNull().default(0),
  playerKey: text("player_key").notNull().default("legacy-owner"),
  playerName: text("player_name"),
  playerIsOwner: integer("player_is_owner", { mode: "boolean" })
    .notNull()
    .default(true),
  mode: text("mode", { enum: ["standard", "daily"] })
    .notNull()
    .default("standard"),
  challengeDate: text("challenge_date"),
  conditionId: text("condition_id"),
  heartsLost: integer("hearts_lost").notNull().default(0),
  shieldBlocks: integer("shield_blocks").notNull().default(0),
  invulnerableBlocks: integer("invulnerable_blocks").notNull().default(0),
  heartsGained: integer("hearts_gained").notNull().default(0),
  fullHeartBonuses: integer("full_heart_bonuses").notNull().default(0),
  runSessionId: text("run_session_id"),
  idempotencyKey: text("idempotency_key"),
  rankedDaily: integer("ranked_daily", { mode: "boolean" })
    .notNull()
    .default(true),
  verified: integer("verified", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per unlocked achievement per player. The catalog (ids, names,
// conditions) lives in server/src/achievements.ts; this table only
// records *that* an achievement unlocked, for whom, and when. The
// composite primary key makes unlocks idempotent per player:
// re-evaluating the same history can never create a duplicate row, and
// an achievement can never un-unlock.
//
// `unlockedAt` is the moment the threshold was crossed. For runs played
// after migration 0006 the client reports the in-run crossing (elapsed
// time + wall clock), the server validates it against the saved run,
// and `unlockPrecision = 'exact'` with `unlockedElapsedMs` set. For
// unlocks earned before that capture existed the exact second was
// never recorded, so `unlockedAt` is the earning run's save time and
// `unlockPrecision = 'run'` — the UI labels it as such rather than
// fabricating precision. Rows written before unlock-date derivation
// existed carry `dateCorrected = false`; the next sync backfills them
// once and flips the flag.
export const achievements = sqliteTable(
  "achievements",
  {
    playerKey: text("player_key").notNull().default("legacy-owner"),
    achievementId: text("achievement_id").notNull(),
    unlockedAt: integer("unlocked_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    dateCorrected: integer("date_corrected", { mode: "boolean" })
      .notNull()
      .default(false),
    /** In-run elapsed ms at crossing; null when precision is 'run'. */
    unlockedElapsedMs: integer("unlocked_elapsed_ms"),
    /** The run that earned the unlock, when known. */
    unlockedRunId: integer("unlocked_run_id"),
    unlockPrecision: text("unlock_precision", { enum: ["exact", "run"] })
      .notNull()
      .default("run"),
  },
  (table) => [primaryKey({ columns: [table.playerKey, table.achievementId] })],
);

// Materialized per-player statistics: every PlayerStats metric plus the
// score-panel aggregates, maintained incrementally in the same atomic
// batch that inserts each run (see actions.ts recordScore), so
// achievement sync and the scores panel never scan the run history in
// steady state. Backfilled from existing history by migration 0006
// (and by ensurePlayerStats for any player whose row is missing).
// `verifyPlayerStats` reconciles this table against the SQL aggregate
// over `scores` and repairs any drift. `difficultyMask` (calm=1,
// classic=2, blitz=4) is what makes `difficultiesPlayed` incrementally
// maintainable: the count alone can't tell whether a run's difficulty
// was already represented.
export const playerStats = sqliteTable("player_stats", {
  playerKey: text("player_key").primaryKey(),
  playerName: text("player_name"),
  playerIsOwner: integer("player_is_owner", { mode: "boolean" })
    .notNull()
    .default(false),
  games: integer("games").notNull().default(0),
  totalCaught: integer("total_caught").notNull().default(0),
  totalComets: integer("total_comets").notNull().default(0),
  totalPowerups: integer("total_powerups").notNull().default(0),
  totalDurationSec: integer("total_duration_sec").notNull().default(0),
  bestScore: integer("best_score").notNull().default(0),
  bestBlitzScore: integer("best_blitz_score").notNull().default(0),
  bestCombo: integer("best_combo").notNull().default(0),
  maxCaughtInRun: integer("max_caught_in_run").notNull().default(0),
  maxCometsInRun: integer("max_comets_in_run").notNull().default(0),
  maxPowerupsInRun: integer("max_powerups_in_run").notNull().default(0),
  longestRunSec: integer("longest_run_sec").notNull().default(0),
  longestCalmSec: integer("longest_calm_sec").notNull().default(0),
  highestLevel: integer("highest_level").notNull().default(0),
  bestAccuracy: integer("best_accuracy").notNull().default(0),
  bestAccuracy15: integer("best_accuracy15").notNull().default(0),
  untouchableCaught: integer("untouchable_caught").notNull().default(0),
  bestGradeRank: integer("best_grade_rank").notNull().default(0),
  difficultiesPlayed: integer("difficulties_played").notNull().default(0),
  difficultyMask: integer("difficulty_mask").notNull().default(0),
  totalScore: integer("total_score").notNull().default(0),
  bestCalm: integer("best_calm").notNull().default(0),
  bestClassic: integer("best_classic").notNull().default(0),
  bestBlitz: integer("best_blitz").notNull().default(0),
  gamesCalm: integer("games_calm").notNull().default(0),
  gamesClassic: integer("games_classic").notNull().default(0),
  gamesBlitz: integer("games_blitz").notNull().default(0),
  bestDaily: integer("best_daily").notNull().default(0),
  gamesDaily: integer("games_daily").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per server-issued run session (migration 0007). startRun
// creates a session bound to the verified player, mode/difficulty and
// — for the daily — the challenge date/condition/seed in force at
// start; recordScore consumes it exactly once. Only the SHA-256 hash
// of the token is stored (`id`), never the token itself. Daily
// attempts are counted here at start (abandoned attempts stay
// visible), and the first started attempt of a day is `ranked`.
// `resultJson` stores the recordScore response so an idempotent retry
// (same key, same payload) returns the original result instead of
// double-counting; a different payload under a consumed session is a
// replay and is rejected.
export const runSessions = sqliteTable("run_sessions", {
  id: text("id").primaryKey(),
  playerKey: text("player_key").notNull(),
  playerName: text("player_name"),
  playerIsOwner: integer("player_is_owner", { mode: "boolean" })
    .notNull()
    .default(false),
  mode: text("mode", { enum: ["standard", "daily"] })
    .notNull()
    .default("standard"),
  difficulty: text("difficulty", { enum: ["calm", "classic", "blitz"] })
    .notNull()
    .default("classic"),
  challengeDate: text("challenge_date"),
  conditionId: text("condition_id"),
  seed: integer("seed"),
  attemptNumber: integer("attempt_number").notNull().default(1),
  ranked: integer("ranked", { mode: "boolean" }).notNull().default(false),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  consumedAt: integer("consumed_at", { mode: "timestamp_ms" }),
  scoreId: integer("score_id"),
  idempotencyKey: text("idempotency_key"),
  payloadHash: text("payload_hash"),
  resultJson: text("result_json"),
});
