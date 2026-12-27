import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
  ACHIEVEMENTS,
  accuracyPercent,
  applyRunToStats,
  diffPlayerStats,
  difficultyBit,
  earliestUnlockSql,
  evaluateAchievements,
  gradeRankForRun,
  materializedAggregateSql,
  statsFromAggregateRow,
  type AchievementDef,
  type EvaluatedAchievement,
  type MaterializedAggregateRow,
  type PlayerStats,
  type RunRow,
} from "./achievements";
import {
  addChallengeDays,
  challengeResetAt,
  dailyChallengeForDate,
  todaysDailyChallenge,
} from "./daily";
import {
  DIFFICULTY_RULES,
  dailyRules,
  type DifficultyRules,
} from "./game-rules";
import {
  isPlausibleCrossing,
  validateRun,
  type RunSubmission,
} from "./validation";


/**
 * Cloudflare adaptation of the original server actions.
 *
 * The game logic below is the same code that runs in the Muse Space;
 * only the host boundary changed. Instead of the Muse runtime calling
 * typed actions with a verified viewer, `src/worker.ts` routes
 * `POST /api/<action>` here, builds a `Ctx` from the D1 binding and
 * the anonymous per-browser player identity (see worker.ts), and
 * validates request/response with the same Zod schemas.
 */
export type Db = DrizzleD1Database<typeof schema>;

export interface Ctx {
  db<T = typeof schema>(schemaMarker?: T): Db;
  identity: PlayerIdentity;
  invalidateQueries(): void;
}

export interface ActionDef<Req extends z.ZodType, Res extends z.ZodType> {
  description: string;
  request: Req;
  response: Res;
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}

function defineAction<Req extends z.ZodType, Res extends z.ZodType>(
  def: ActionDef<Req, Res>,
): ActionDef<Req, Res> {
  return def;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ActionsModule = Record<string, ActionDef<any, any>>;

const difficulty = z.enum(["calm", "classic", "blitz"]);
type Difficulty = z.infer<typeof difficulty>;

const tier = z.enum(["bronze", "silver", "gold", "platinum"]);

// ---------------------------------------------------------------------------
// Player identity (public web).
//
// There is no Muse account on the public web, so identity is an
// anonymous per-browser player id: the client generates a UUID once,
// keeps it in localStorage, and sends it (plus an editable display
// name) as headers on every API call; worker.ts validates the shape
// and builds `ctx.identity` from it. The id is the identity key for
// runs, achievements, stats, daily attempts, and leaderboard entries.
//
// Trust boundary (stated honestly): anyone who copies their own
// player id to another browser becomes that player, and clearing
// browser storage starts a fresh player. What does NOT change is
// score integrity: runs still need a server-issued single-use
// session and must pass the same mathematical validation, so a
// forged or replayed score is rejected no matter who sends it.
// ---------------------------------------------------------------------------

const LEGACY_PLAYER_KEY = "legacy-owner";

export interface PlayerIdentity {
  key: string;
  name: string | null;
  isOwner: boolean;
}

function resolveIdentity(ctx: Ctx): PlayerIdentity {
  return ctx.identity;
}

/** Display name for a leaderboard entry, relative to the viewer. */
function displayName(
  entry: { playerKey: string; playerName: string | null; playerIsOwner: boolean },
  viewer: PlayerIdentity,
): string {
  if (entry.playerKey === viewer.key) return "You";
  if (entry.playerName) return entry.playerName;
  return "Anonymous player";
}

/**
 * Bound-variable budget per SQL statement.
 *
 * D1 caps bound parameters at 100 per statement -- far below local
 * SQLite/libSQL -- and this code runs on D1 both on Cloudflare and
 * on the Space's shared-link runtime. A first big run can unlock
 * 20+ achievements at once; inserting them in one statement (7
 * variables per row) blew the cap and the whole save rolled back
 * with "D1_ERROR: too many SQL variables". Every multi-row insert
 * is therefore chunked so no statement exceeds 90 bound variables
 * (12 achievement rows = 84), with the chunks inside the same
 * atomic batch so integrity/idempotency semantics are unchanged.
 * All other statements here are single-row or fixed-shape and peak
 * at ~66 variables (the player_stats upsert); there are no
 * inArray-style queries. Keep it that way, or chunk through here.
 */
const MAX_BOUND_VARIABLES_PER_STATEMENT = 90;
/** Bound variables per achievements row (7 columns inserted). */
const ACHIEVEMENT_ROW_VARIABLES = 7;

function chunkByVariableBudget<T>(
  rows: readonly T[],
  variablesPerRow: number,
): T[][] {
  const size = Math.max(
    1,
    Math.floor(MAX_BOUND_VARIABLES_PER_STATEMENT / variablesPerRow),
  );
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}

/**
 * Legacy-row claiming from the Muse Space version. The Cloudflare
 * database starts empty and no identity here is an owner, so this is
 * always a no-op; it is kept so the shared action code below stays
 * identical to the original.
 */
async function claimLegacyRows(ctx: Ctx, identity: PlayerIdentity): Promise<void> {
  if (!identity.isOwner || identity.key === LEGACY_PLAYER_KEY) return;
  const db = ctx.db<typeof schema>();
  const [legacy] = await db
    .select({ id: schema.scores.id })
    .from(schema.scores)
    .where(eq(schema.scores.playerKey, LEGACY_PLAYER_KEY))
    .limit(1);
  const [legacyStats] = await db
    .select({ playerKey: schema.playerStats.playerKey })
    .from(schema.playerStats)
    .where(eq(schema.playerStats.playerKey, LEGACY_PLAYER_KEY))
    .limit(1);
  const [legacyAch] = await db
    .select({ achievementId: schema.achievements.achievementId })
    .from(schema.achievements)
    .where(eq(schema.achievements.playerKey, LEGACY_PLAYER_KEY))
    .limit(1);
  if (!legacy && !legacyStats && !legacyAch) return;
  const [ownerStats] = await db
    .select({ playerKey: schema.playerStats.playerKey })
    .from(schema.playerStats)
    .where(eq(schema.playerStats.playerKey, identity.key))
    .limit(1);
  // Concurrency-safe claim: drop legacy achievement rows the owner
  // already has (primary-key collision), and if an owner stats row
  // already exists the legacy stats row is redundant — the aggregate
  // over the claimed scores is the truth either way — so delete it
  // instead of colliding on the primary key. The whole claim is one
  // atomic batch; a concurrent claim that wins the race leaves
  // nothing legacy behind for this one to move.
  const statements: BatchItem<"sqlite">[] = [
    db.run(sql`
      delete from achievements
      where player_key = ${LEGACY_PLAYER_KEY}
        and achievement_id in (
          select achievement_id from achievements
          where player_key = ${identity.key})`),
    db
      .update(schema.scores)
      .set({ playerKey: identity.key, playerIsOwner: true })
      .where(eq(schema.scores.playerKey, LEGACY_PLAYER_KEY)),
    db
      .update(schema.achievements)
      .set({ playerKey: identity.key })
      .where(eq(schema.achievements.playerKey, LEGACY_PLAYER_KEY)),
    ownerStats
      ? db
          .delete(schema.playerStats)
          .where(eq(schema.playerStats.playerKey, LEGACY_PLAYER_KEY))
      : db
          .update(schema.playerStats)
          .set({ playerKey: identity.key, playerIsOwner: true })
          .where(eq(schema.playerStats.playerKey, LEGACY_PLAYER_KEY)),
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

// ---------------------------------------------------------------------------
// Materialized player stats.
//
// player_stats is maintained incrementally in the same atomic batch
// that inserts each run, so achievement sync and the scores panel read
// one row and never scan the run history in steady state. The SQL
// aggregate over `scores` is kept as the backfill/reconciliation
// reference (verifyPlayerStats proves the two agree).
// ---------------------------------------------------------------------------

interface MaterializedStats {
  stats: PlayerStats;
  difficultyMask: number;
  totalScore: number;
  /** Standard-mode records only; daily is tracked separately. */
  bestByDifficulty: Record<Difficulty, number>;
  gamesByDifficulty: Record<Difficulty, number>;
  bestDaily: number;
  gamesDaily: number;
  /** player_stats.updated_at (ms), for optimistic-concurrency repair. */
  updatedAtMs: number;
}

type PlayerStatsRow = typeof schema.playerStats.$inferSelect;

function materializedFromRow(row: PlayerStatsRow): MaterializedStats {
  return {
    stats: {
      games: row.games,
      totalCaught: row.totalCaught,
      totalComets: row.totalComets,
      totalPowerups: row.totalPowerups,
      totalDurationSec: row.totalDurationSec,
      bestScore: row.bestScore,
      bestBlitzScore: row.bestBlitzScore,
      bestCombo: row.bestCombo,
      maxCaughtInRun: row.maxCaughtInRun,
      maxCometsInRun: row.maxCometsInRun,
      maxPowerupsInRun: row.maxPowerupsInRun,
      longestRunSec: row.longestRunSec,
      longestCalmSec: row.longestCalmSec,
      highestLevel: row.highestLevel,
      bestAccuracy: row.bestAccuracy,
      bestAccuracy15: row.bestAccuracy15,
      untouchableCaught: row.untouchableCaught,
      bestGradeRank: row.bestGradeRank,
      difficultiesPlayed: row.difficultiesPlayed,
    },
    difficultyMask: row.difficultyMask,
    totalScore: row.totalScore,
    bestByDifficulty: {
      calm: row.bestCalm,
      classic: row.bestClassic,
      blitz: row.bestBlitz,
    },
    gamesByDifficulty: {
      calm: row.gamesCalm,
      classic: row.gamesClassic,
      blitz: row.gamesBlitz,
    },
    bestDaily: row.bestDaily,
    gamesDaily: row.gamesDaily,
    updatedAtMs: row.updatedAt.getTime(),
  };
}

function materializedFromAggregate(
  row: MaterializedAggregateRow | undefined,
): MaterializedStats {
  const n = (v: number | null | undefined) => Math.round(v ?? 0);
  return {
    stats: statsFromAggregateRow(row),
    difficultyMask: n(row?.difficultyMask),
    totalScore: n(row?.totalScore),
    bestByDifficulty: {
      calm: n(row?.bestCalm),
      classic: n(row?.bestClassic),
      blitz: n(row?.bestBlitz),
    },
    gamesByDifficulty: {
      calm: n(row?.gamesCalm),
      classic: n(row?.gamesClassic),
      blitz: n(row?.gamesBlitz),
    },
    bestDaily: n(row?.bestDaily),
    gamesDaily: n(row?.gamesDaily),
    updatedAtMs: 0,
  };
}

function statsRowValues(
  identity: PlayerIdentity,
  materialized: MaterializedStats,
): typeof schema.playerStats.$inferInsert {
  const s = materialized.stats;
  return {
    playerKey: identity.key,
    playerName: identity.name,
    playerIsOwner: identity.isOwner,
    games: s.games,
    totalCaught: s.totalCaught,
    totalComets: s.totalComets,
    totalPowerups: s.totalPowerups,
    totalDurationSec: s.totalDurationSec,
    bestScore: s.bestScore,
    bestBlitzScore: s.bestBlitzScore,
    bestCombo: s.bestCombo,
    maxCaughtInRun: s.maxCaughtInRun,
    maxCometsInRun: s.maxCometsInRun,
    maxPowerupsInRun: s.maxPowerupsInRun,
    longestRunSec: s.longestRunSec,
    longestCalmSec: s.longestCalmSec,
    highestLevel: s.highestLevel,
    bestAccuracy: s.bestAccuracy,
    bestAccuracy15: s.bestAccuracy15,
    untouchableCaught: s.untouchableCaught,
    bestGradeRank: s.bestGradeRank,
    difficultiesPlayed: s.difficultiesPlayed,
    difficultyMask: materialized.difficultyMask,
    totalScore: materialized.totalScore,
    bestCalm: materialized.bestByDifficulty.calm,
    bestClassic: materialized.bestByDifficulty.classic,
    bestBlitz: materialized.bestByDifficulty.blitz,
    gamesCalm: materialized.gamesByDifficulty.calm,
    gamesClassic: materialized.gamesByDifficulty.classic,
    gamesBlitz: materialized.gamesByDifficulty.blitz,
    bestDaily: materialized.bestDaily,
    gamesDaily: materialized.gamesDaily,
    updatedAt: new Date(),
  };
}

/**
 * The player's materialized stats, backfilling from the run-history
 * aggregate exactly once if the row is missing (new player, or history
 * that predates the table). Read-only viewers can't write the backfill;
 * they still get the aggregate values for this response.
 */
async function ensurePlayerStats(
  ctx: Ctx,
  identity: PlayerIdentity,
): Promise<MaterializedStats> {
  await claimLegacyRows(ctx, identity);
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.playerStats)
    .where(eq(schema.playerStats.playerKey, identity.key))
    .limit(1);
  if (row) return materializedFromRow(row);
  const [aggregate] = await db.all<MaterializedAggregateRow>(
    materializedAggregateSql(identity.key),
  );
  const materialized = materializedFromAggregate(aggregate);
  try {
    await db
      .insert(schema.playerStats)
      .values(statsRowValues(identity, materialized))
      .onConflictDoNothing();
  } catch {
    // View-only access: serve the aggregate without persisting it.
  }
  return materialized;
}

// ---------------------------------------------------------------------------
// Achievements sync (retroactive unlocks + legacy date correction).
// Steady state reads player_stats + achievements only; the per-
// achievement unlock-date queries run solely for newly unlocking or
// legacy rows, exactly as before.
// ---------------------------------------------------------------------------

/** One catalog entry with the player's progress, as the client renders it. */
const achievementRow = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  category: z.string(),
  tier,
  glyph: z.string(),
  /**
   * Which PlayerStats metric this measures. The client uses it only to
   * predict mid-run threshold crossings for toasts/on-track indicators;
   * unlocks themselves are derived here, never from the client.
   */
  metric: z.enum([
    "games",
    "totalCaught",
    "totalComets",
    "totalPowerups",
    "totalDurationSec",
    "bestScore",
    "bestBlitzScore",
    "bestCombo",
    "maxCaughtInRun",
    "maxCometsInRun",
    "maxPowerupsInRun",
    "longestRunSec",
    "longestCalmSec",
    "highestLevel",
    "bestAccuracy",
    "bestAccuracy15",
    "untouchableCaught",
    "bestGradeRank",
    "difficultiesPlayed",
  ]),
  current: z.number(),
  target: z.number(),
  format: z.enum(["number", "time", "percent", "grade"]),
  unlocked: z.boolean(),
  unlockedAt: z.string().nullable(),
  /** In-run elapsed ms at crossing; null unless precision is exact. */
  unlockedElapsedMs: z.number().nullable(),
  /**
   * 'exact' = the captured in-run crossing moment; 'run' = the earning
   * run's save time (the exact second was never recorded).
   */
  unlockPrecision: z.enum(["exact", "run"]).nullable(),
});

/** Compact form used for "just unlocked" notifications. */
const unlockedSummary = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  tier,
  glyph: z.string(),
  unlockedElapsedMs: z.number().nullable(),
  unlockPrecision: z.enum(["exact", "run"]),
});

function summarize(
  a: AchievementDef,
  elapsedMs: number | null,
  precision: "exact" | "run",
) {
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    tier: a.tier,
    glyph: a.glyph,
    unlockedElapsedMs: elapsedMs,
    unlockPrecision: precision,
  };
}

interface UnlockRecord {
  unlockedAt: Date;
  unlockedElapsedMs: number | null;
  unlockPrecision: "exact" | "run";
}

/**
 * Re-evaluates the catalog against materialized stats and persists any
 * unlocks not yet recorded (retroactive unlocks from older runs, with
 * the earning run's date). Idempotent: the composite primary key plus
 * onConflictDoNothing makes duplicates impossible.
 */
async function syncAchievements(
  ctx: Ctx,
  identity: PlayerIdentity,
): Promise<{
  evaluated: EvaluatedAchievement[];
  unlocksById: Map<string, UnlockRecord>;
}> {
  const db = ctx.db<typeof schema>();
  const { stats } = await ensurePlayerStats(ctx, identity);
  const evaluated = evaluateAchievements(stats);
  const existing = await db
    .select()
    .from(schema.achievements)
    .where(eq(schema.achievements.playerKey, identity.key));
  const existingById = new Map(existing.map((r) => [r.achievementId, r]));
  const unlocksById = new Map<string, UnlockRecord>(
    existing.map((r) => [
      r.achievementId,
      {
        unlockedAt: r.unlockedAt,
        unlockedElapsedMs: r.unlockedElapsedMs,
        unlockPrecision: r.unlockPrecision,
      },
    ]),
  );
  // Monotonic: a persisted unlock can never re-lock, even if a metric
  // definition change (daily leaving Classic records) drops the
  // evaluated value below target. Display progress for such rows is
  // shown complete.
  for (const a of evaluated) {
    if (!a.unlocked && existingById.has(a.id)) {
      a.unlocked = true;
      a.current = a.target;
    }
  }
  const newlyUnlocked = evaluated.filter(
    (a) => a.unlocked && !existingById.has(a.id),
  );
  const needsDateCorrection = ACHIEVEMENTS.filter((def) => {
    const row = existingById.get(def.id);
    return row !== undefined && !row.dateCorrected;
  });

  const deriveUnlockDate = async (
    def: AchievementDef,
  ): Promise<Date | null> => {
    const row = await db.get<{ unlockedAt: number | null }>(
      earliestUnlockSql(def, identity.key),
    );
    return row?.unlockedAt != null ? new Date(row.unlockedAt) : null;
  };

  if (newlyUnlocked.length > 0) {
    const values = [];
    for (const def of newlyUnlocked) {
      const unlockedAt = (await deriveUnlockDate(def)) ?? new Date();
      unlocksById.set(def.id, {
        unlockedAt,
        unlockedElapsedMs: null,
        unlockPrecision: "run",
      });
      values.push({
        playerKey: identity.key,
        achievementId: def.id,
        unlockedAt,
        dateCorrected: true,
        unlockedElapsedMs: null,
        unlockedRunId: null,
        unlockPrecision: "run" as const,
      });
    }
    try {
      // Chunked for D1's bound-variable cap (see
      // chunkByVariableBudget); one batch keeps it atomic.
      const statements: BatchItem<"sqlite">[] = chunkByVariableBudget(
        values,
        ACHIEVEMENT_ROW_VARIABLES,
      ).map((chunk) =>
        db.insert(schema.achievements).values(chunk).onConflictDoNothing(),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
    } catch {
      // View-only access: report the unlocks without persisting them.
    }
  }

  for (const def of needsDateCorrection) {
    const derived = await deriveUnlockDate(def);
    if (!derived) continue;
    try {
      await db
        .update(schema.achievements)
        .set({ unlockedAt: derived, dateCorrected: true })
        .where(
          and(
            eq(schema.achievements.playerKey, identity.key),
            eq(schema.achievements.achievementId, def.id),
          ),
        );
    } catch {
      continue;
    }
    const prior = unlocksById.get(def.id);
    unlocksById.set(def.id, {
      unlockedAt: derived,
      unlockedElapsedMs: prior?.unlockedElapsedMs ?? null,
      unlockPrecision: prior?.unlockPrecision ?? "run",
    });
  }

  return { evaluated, unlocksById };
}

// ---------------------------------------------------------------------------
// Leaderboard ranking. Runs are ranked by score, then best streak, then
// accuracy, then shorter duration, then earlier finish — a total order,
// so ranks are stable and ties never share a place ambiguously.
// ---------------------------------------------------------------------------

// Star accuracy: comets are bonus-only and excluded from both sides.
const ACCURACY_EXPR = sql.raw(
  "(case when (stars_caught - comets_caught) + stars_missed = 0 then 100 " +
    "else round((stars_caught - comets_caught) * 100.0 / " +
    "((stars_caught - comets_caught) + stars_missed)) end)",
);

const leaderboardEntry = z.object({
  rank: z.number(),
  runId: z.number(),
  playerName: z.string(),
  isYou: z.boolean(),
  isOwner: z.boolean(),
  score: z.number(),
  difficulty,
  mode: z.enum(["standard", "daily"]),
  challengeDate: z.string().nullable(),
  conditionId: z.string().nullable(),
  bestCombo: z.number(),
  accuracy: z.number(),
  durationSec: z.number(),
  levelReached: z.number(),
  starsCaught: z.number(),
  createdAt: z.string(),
});

const leaderboardBoard = z.object({
  entries: z.array(leaderboardEntry),
  /** The viewer's best rank on this board, null if they have no run. */
  yourRank: z.number().nullable(),
  yourBest: z.number().nullable(),
});

type BoardScope =
  | { kind: "overall" }
  | { kind: "difficulty"; difficulty: Difficulty }
  | { kind: "daily"; date: string };

function scopeWhere(scope: BoardScope) {
  switch (scope.kind) {
    case "difficulty":
      // Difficulty boards are standard-mode records; daily runs never
      // contaminate Classic (or any difficulty) rankings.
      return sql`mode = 'standard' and difficulty = ${scope.difficulty}`;
    case "daily":
      // Only each player's first started attempt of the day ranks.
      return sql`mode = 'daily' and challenge_date = ${scope.date} and ranked_daily = 1`;
    default:
      return sql`mode = 'standard'`;
  }
}

interface LeaderboardRow {
  id: number;
  playerKey: string;
  playerName: string | null;
  playerIsOwner: number;
  score: number;
  difficulty: Difficulty;
  mode: "standard" | "daily";
  challengeDate: string | null;
  conditionId: string | null;
  bestCombo: number;
  accuracy: number;
  durationSec: number;
  levelReached: number;
  starsCaught: number;
  createdAt: number;
}

const BOARD_COLUMNS = sql.raw(
  "id, player_key as playerKey, player_name as playerName, " +
    "player_is_owner as playerIsOwner, score, difficulty, mode, " +
    "challenge_date as challengeDate, condition_id as conditionId, " +
    "best_combo as bestCombo, " +
    "(case when (stars_caught - comets_caught) + stars_missed = 0 then 100 " +
    "else round((stars_caught - comets_caught) * 100.0 / " +
    "((stars_caught - comets_caught) + stars_missed)) end) as accuracy, " +
    "duration_sec as durationSec, level_reached as levelReached, " +
    "stars_caught as starsCaught, created_at as createdAt",
);

/**
 * One board: each player's single best run in scope (per-player-best,
 * so one player cannot fill the top 10), ranked by the total order.
 */
async function leaderboardBoardFor(
  ctx: Ctx,
  identity: PlayerIdentity,
  scope: BoardScope,
  limit = 10,
): Promise<z.infer<typeof leaderboardBoard>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.all<LeaderboardRow>(sql`
    select ${BOARD_COLUMNS} from (
      select *, row_number() over (
        partition by player_key
        order by score desc, best_combo desc, ${ACCURACY_EXPR} desc,
          duration_sec asc, created_at asc, id asc
      ) as rn
      from scores where ${scopeWhere(scope)}
    ) where rn = 1
    order by score desc, best_combo desc, accuracy desc,
      duration_sec asc, created_at asc, id asc
    limit ${limit}`);
  const entries = rows.map((r, i) => ({
    rank: i + 1,
    runId: r.id,
    playerName: displayName(
      { playerKey: r.playerKey, playerName: r.playerName, playerIsOwner: r.playerIsOwner === 1 },
      identity,
    ),
    isYou: r.playerKey === identity.key,
    isOwner: r.playerIsOwner === 1,
    score: r.score,
    difficulty: r.difficulty,
    mode: r.mode,
    challengeDate: r.challengeDate,
    conditionId: r.conditionId,
    bestCombo: r.bestCombo,
    accuracy: Math.round(r.accuracy),
    durationSec: r.durationSec,
    levelReached: r.levelReached,
    starsCaught: r.starsCaught,
    createdAt: new Date(r.createdAt).toISOString(),
  }));

  // The viewer's own best run on this board and its per-player rank,
  // even when it sits below the displayed top entries.
  const [mine] = await db.all<LeaderboardRow>(sql`
    select ${BOARD_COLUMNS}
    from scores where ${scopeWhere(scope)} and player_key = ${identity.key}
    order by score desc, best_combo desc, accuracy desc,
      duration_sec asc, created_at asc, id asc
    limit 1`);
  if (!mine) return { entries, yourRank: null, yourBest: null };
  const yourRank = await rankOfRun(ctx, scope, { ...mine, playerKey: identity.key });
  return { entries, yourRank, yourBest: mine.score };
}

/**
 * 1-based per-player rank of a run within a board scope: how many
 * players' best runs beat it under the total order, plus one.
 */
async function rankOfRun(
  ctx: Ctx,
  scope: BoardScope,
  run: {
    playerKey?: string;
    score: number;
    bestCombo: number;
    accuracy: number;
    durationSec: number;
    createdAt: number;
    id: number;
  },
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.all<{ better: number }>(sql`
    select count(*) as better from (
      select player_key, score, best_combo, ${ACCURACY_EXPR} as accuracy,
        duration_sec, created_at, id,
        row_number() over (
          partition by player_key
          order by score desc, best_combo desc, ${ACCURACY_EXPR} desc,
            duration_sec asc, created_at asc, id asc
        ) as rn
      from scores where ${scopeWhere(scope)}
    ) where rn = 1 and player_key <> ${run.playerKey ?? ""}
      and (
      score > ${run.score}
      or (score = ${run.score} and best_combo > ${run.bestCombo})
      or (score = ${run.score} and best_combo = ${run.bestCombo}
          and accuracy > ${run.accuracy})
      or (score = ${run.score} and best_combo = ${run.bestCombo}
          and accuracy = ${run.accuracy}
          and duration_sec < ${run.durationSec})
      or (score = ${run.score} and best_combo = ${run.bestCombo}
          and accuracy = ${run.accuracy}
          and duration_sec = ${run.durationSec}
          and created_at < ${run.createdAt})
      or (score = ${run.score} and best_combo = ${run.bestCombo}
          and accuracy = ${run.accuracy}
          and duration_sec = ${run.durationSec}
          and created_at = ${run.createdAt} and id < ${run.id})
    )`);
  return (row?.better ?? 0) + 1;
}

// ---------------------------------------------------------------------------

const scoreRow = z.object({
  id: z.number(),
  score: z.number(),
  starsCaught: z.number(),
  bestCombo: z.number(),
  durationSec: z.number(),
  difficulty,
  levelReached: z.number(),
  cometsCaught: z.number(),
  starsMissed: z.number(),
  shardsHit: z.number(),
  powerupsCollected: z.number(),
  mode: z.enum(["standard", "daily"]),
  challengeDate: z.string().nullable(),
  conditionId: z.string().nullable(),
  rankedDaily: z.boolean(),
  verified: z.boolean(),
  createdAt: z.string(),
});

const byDifficulty = z.object({
  calm: z.number(),
  classic: z.number(),
  blitz: z.number(),
});


// ---------------------------------------------------------------------------
// Run sessions (competitive integrity).
//
// startRun issues a single-use token bound to the verified player,
// mode/difficulty and — for the daily — the challenge in force at
// start. Only the token's SHA-256 hash is stored. recordScore must
// present the token, consumes it exactly once in the same atomic
// batch that saves the run, and validates the summary mathematically
// (see validation.ts). Retries with the same idempotency key and
// payload return the stored result; any other reuse is a replay and
// is rejected. Daily attempts are counted at start, and the first
// started attempt of a day is the ranked attempt; later attempts are
// practice (saved, lifetime-counted, but not daily-ranked).
// ---------------------------------------------------------------------------

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Metrics that can truthfully cross mid-run (mirrors live-achievements). */
const LIVE_SAFE_METRICS: ReadonlySet<string> = new Set([
  "bestScore", "bestBlitzScore", "bestCombo", "maxCaughtInRun",
  "maxCometsInRun", "maxPowerupsInRun", "longestRunSec", "longestCalmSec",
  "highestLevel", "totalCaught", "totalComets", "totalPowerups",
  "totalDurationSec",
]);

const recordScoreResponse = z.object({
  id: z.number(),
  isNewBest: z.boolean(),
  isFirstRunInDifficulty: z.boolean(),
  best: z.number(),
  previousBest: z.number(),
  mode: z.enum(["standard", "daily"]),
  challengeDate: z.string().nullable(),
  conditionId: z.string().nullable(),
  dailyCredited: z.boolean(),
  isDailyBest: z.boolean(),
  dailyBest: z.number().nullable(),
  /** Per-player overall rank; null for daily runs. */
  leaderboardRank: z.number().nullable(),
  /** Per-player daily rank; null unless this was the ranked attempt. */
  dailyRank: z.number().nullable(),
  rankedDaily: z.boolean(),
  attemptNumber: z.number(),
  /** True when this response is an idempotent replay of the save. */
  duplicate: z.boolean(),
  newAchievements: z.array(unlockedSummary),
});

export const Actions = {
  getScores: defineAction({
    description:
      "Returns the player's Starfall best scores (standard modes overall and per difficulty, plus daily separately), a filtered page of recent runs, and lifetime totals from materialized stats.",
    request: z.object({
      /** Recent-runs filter, applied server-side over the full history. */
      filter: z.enum(["all", "calm", "classic", "blitz", "daily"]).default("all"),
      limit: z.number().int().min(1).max(50).default(15),
      offset: z.number().int().min(0).max(100_000).default(0),
    }),
    response: z.object({
      /** Best standard-mode score (daily never counts here). */
      best: z.number(),
      bestByDifficulty: byDifficulty,
      gamesByDifficulty: byDifficulty,
      bestDaily: z.number(),
      gamesDaily: z.number(),
      gamesPlayed: z.number(),
      totalStars: z.number(),
      totalComets: z.number(),
      bestCombo: z.number(),
      totalDurationSec: z.number(),
      averageScore: z.number(),
      recent: z.array(scoreRow),
      /** Total runs matching the filter (for pagination). */
      recentTotal: z.number(),
    }),
    async handler(ctx, args) {
      const identity = resolveIdentity(ctx);
      const materialized = await ensurePlayerStats(ctx, identity);
      const db = ctx.db<typeof schema>();
      const filterWhere =
        args.filter === "all"
          ? sql`player_key = ${identity.key}`
          : args.filter === "daily"
            ? sql`player_key = ${identity.key} and mode = 'daily'`
            : sql`player_key = ${identity.key} and mode = 'standard' and difficulty = ${args.filter}`;
      const recentRows = await db.all<Record<string, unknown>>(sql`
        select id, score, stars_caught as starsCaught, best_combo as bestCombo,
          duration_sec as durationSec, difficulty, level_reached as levelReached,
          comets_caught as cometsCaught, stars_missed as starsMissed,
          shards_hit as shardsHit, powerups_collected as powerupsCollected,
          mode, challenge_date as challengeDate, condition_id as conditionId,
          ranked_daily as rankedDaily, verified, created_at as createdAt
        from scores where ${filterWhere}
        order by id desc limit ${args.limit} offset ${args.offset}`);
      const [countRow] = await db.all<{ total: number }>(sql`
        select count(*) as total from scores where ${filterWhere}`);
      const { stats } = materialized;
      return {
        best: Math.max(
          materialized.bestByDifficulty.calm,
          materialized.bestByDifficulty.classic,
          materialized.bestByDifficulty.blitz,
        ),
        bestByDifficulty: materialized.bestByDifficulty,
        gamesByDifficulty: materialized.gamesByDifficulty,
        bestDaily: materialized.bestDaily,
        gamesDaily: materialized.gamesDaily,
        gamesPlayed: stats.games,
        totalStars: stats.totalCaught,
        totalComets: stats.totalComets,
        bestCombo: stats.bestCombo,
        totalDurationSec: stats.totalDurationSec,
        averageScore:
          stats.games > 0 ? Math.round(materialized.totalScore / stats.games) : 0,
        recent: recentRows.map((r) => ({
          id: Number(r.id),
          score: Number(r.score),
          starsCaught: Number(r.starsCaught),
          bestCombo: Number(r.bestCombo),
          durationSec: Number(r.durationSec),
          difficulty: r.difficulty as Difficulty,
          levelReached: Number(r.levelReached),
          cometsCaught: Number(r.cometsCaught),
          starsMissed: Number(r.starsMissed),
          shardsHit: Number(r.shardsHit),
          powerupsCollected: Number(r.powerupsCollected),
          mode: r.mode as "standard" | "daily",
          challengeDate: (r.challengeDate as string | null) ?? null,
          conditionId: (r.conditionId as string | null) ?? null,
          rankedDaily: Number(r.rankedDaily) === 1,
          verified: Number(r.verified) === 1,
          createdAt: new Date(Number(r.createdAt)).toISOString(),
        })),
        recentTotal: countRow?.total ?? 0,
      };
    },
  }),

  getAchievements: defineAction({
    description:
      "Returns the full Starfall achievements catalog with the player's progress, locked/unlocked state, and unlock moments (exact in-run crossing when captured, otherwise the earning run's save time).",
    request: z.object({}),
    response: z.object({
      total: z.number(),
      unlockedCount: z.number(),
      achievements: z.array(achievementRow),
    }),
    async handler(ctx) {
      const identity = resolveIdentity(ctx);
      const { evaluated, unlocksById } = await syncAchievements(ctx, identity);
      return {
        total: evaluated.length,
        unlockedCount: evaluated.filter((a) => a.unlocked).length,
        achievements: evaluated.map((a) => {
          const unlock = unlocksById.get(a.id);
          return {
            id: a.id,
            name: a.name,
            description: a.description,
            category: a.category,
            tier: a.tier,
            glyph: a.glyph,
            metric: a.metric,
            current: a.current,
            target: a.target,
            format: a.format,
            unlocked: a.unlocked,
            unlockedAt: unlock?.unlockedAt.toISOString() ?? null,
            unlockedElapsedMs: unlock?.unlockedElapsedMs ?? null,
            unlockPrecision: unlock?.unlockPrecision ?? null,
          };
        }),
      };
    },
  }),

  getDailyChallenge: defineAction({
    description:
      "Returns today's Asia/Colombo daily challenge (deterministic condition and seed), attempts started/finished today, ranked-attempt status, best today, daily streaks, and recent daily history.",
    request: z.object({}),
    response: z.object({
      date: z.string(),
      timezone: z.string(),
      seed: z.number(),
      condition: z.object({
        id: z.string(),
        name: z.string(),
        tagline: z.string(),
        livesDelta: z.number(),
        speedFactor: z.number(),
        spawnFactor: z.number(),
        shardChance: z.number(),
        cometChance: z.number(),
        powerupEverySec: z.number(),
      }),
      powerupCycleOffset: z.number(),
      resetsAt: z.string(),
      /** Attempts started today (counted at start, incl. abandoned). */
      attemptsToday: z.number(),
      /** Finished daily runs today. */
      finishedToday: z.number(),
      /** True while today's ranked (first started) attempt is unused. */
      rankedAvailable: z.boolean(),
      /** Score of today's ranked attempt, once finished. */
      rankedScoreToday: z.number().nullable(),
      bestToday: z.number().nullable(),
      currentStreak: z.number(),
      longestStreak: z.number(),
      totalDailyDays: z.number(),
      history: z.array(
        z.object({
          date: z.string(),
          conditionId: z.string().nullable(),
          attempts: z.number(),
          best: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const identity = resolveIdentity(ctx);
      await claimLegacyRows(ctx, identity);
      const challenge = todaysDailyChallenge(new Date());
      const db = ctx.db<typeof schema>();
      const grouped = await db.all<{
        date: string;
        conditionId: string | null;
        attempts: number;
        best: number;
      }>(sql`
        select challenge_date as date, max(condition_id) as conditionId,
          count(*) as attempts, max(score) as best
        from scores
        where player_key = ${identity.key} and mode = 'daily'
          and challenge_date is not null
        group by challenge_date order by challenge_date desc
        limit 1826`);
      const today = grouped.find((g) => g.date === challenge.date);
      const playedDates = new Set(grouped.map((g) => g.date));

      // Current streak: consecutive played days ending today, or ending
      // yesterday while today is still playable.
      let cursor = playedDates.has(challenge.date)
        ? challenge.date
        : addChallengeDays(challenge.date, -1);
      let currentStreak = 0;
      while (playedDates.has(cursor)) {
        currentStreak += 1;
        cursor = addChallengeDays(cursor, -1);
      }
      let longestStreak = 0;
      for (const date of playedDates) {
        if (playedDates.has(addChallengeDays(date, -1))) continue;
        let length = 0;
        let day = date;
        while (playedDates.has(day)) {
          length += 1;
          day = addChallengeDays(day, 1);
        }
        longestStreak = Math.max(longestStreak, length);
      }

      // Attempts are counted at start from run sessions, so an
      // abandoned first attempt is visible and cannot be quietly
      // retried as the ranked attempt. Legacy finished runs (before
      // sessions existed) still count as attempts.
      const [startedRow] = await db.all<{ started: number }>(sql`
        select count(*) as started from run_sessions
        where player_key = ${identity.key} and mode = 'daily'
          and challenge_date = ${challenge.date}`);
      const [rankedRow] = await db.all<{ best: number | null }>(sql`
        select max(score) as best from scores
        where player_key = ${identity.key} and mode = 'daily'
          and challenge_date = ${challenge.date} and ranked_daily = 1`);
      const startedToday = startedRow?.started ?? 0;
      const finishedToday = today?.attempts ?? 0;

      return {
        date: challenge.date,
        timezone: "Asia/Colombo",
        seed: challenge.seed,
        condition: challenge.condition,
        powerupCycleOffset: challenge.powerupCycleOffset,
        resetsAt: challenge.resetsAt,
        attemptsToday: Math.max(startedToday, finishedToday),
        finishedToday,
        rankedAvailable: startedToday === 0 && finishedToday === 0,
        rankedScoreToday: rankedRow?.best ?? null,
        bestToday: today?.best ?? null,
        currentStreak,
        longestStreak,
        totalDailyDays: grouped.length,
        history: grouped.slice(0, 14).map((g) => ({
          date: g.date,
          conditionId: g.conditionId,
          attempts: g.attempts,
          best: g.best,
        })),
      };
    },
  }),

  getLeaderboard: defineAction({
    description:
      "Returns the Starfall leaderboard: overall and per-difficulty standard-mode boards plus today's daily board (first started attempt per player), one best run per player, ranked by score with streak/accuracy/duration tie-breaking.",
    request: z.object({}),
    response: z.object({
      date: z.string(),
      overall: leaderboardBoard,
      calm: leaderboardBoard,
      classic: leaderboardBoard,
      blitz: leaderboardBoard,
      daily: leaderboardBoard,
    }),
    async handler(ctx) {
      const identity = resolveIdentity(ctx);
      await claimLegacyRows(ctx, identity);
      const challenge = todaysDailyChallenge(new Date());
      const [overall, calm, classic, blitz, daily] = await Promise.all([
        leaderboardBoardFor(ctx, identity, { kind: "overall" }),
        leaderboardBoardFor(ctx, identity, { kind: "difficulty", difficulty: "calm" }),
        leaderboardBoardFor(ctx, identity, { kind: "difficulty", difficulty: "classic" }),
        leaderboardBoardFor(ctx, identity, { kind: "difficulty", difficulty: "blitz" }),
        leaderboardBoardFor(ctx, identity, { kind: "daily", date: challenge.date }),
      ]);
      return { date: challenge.date, overall, calm, classic, blitz, daily };
    },
  }),

  verifyPlayerStats: defineAction({
    description:
      "Reconciles the player's materialized stats against the SQL aggregate over their full run history, optionally repairing any drift, and reports field-level differences.",
    request: z.object({ repair: z.boolean().default(false) }),
    response: z.object({
      matches: z.boolean(),
      repaired: z.boolean(),
      gamesChecked: z.number(),
      checkedAt: z.string(),
      differences: z.array(
        z.object({
          field: z.string(),
          materialized: z.number(),
          actual: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const identity = resolveIdentity(ctx);
      const materialized = await ensurePlayerStats(ctx, identity);
      const db = ctx.db<typeof schema>();
      const [aggregate] = await db.all<MaterializedAggregateRow>(
        materializedAggregateSql(identity.key),
      );
      const actual = materializedFromAggregate(aggregate);
      const differences: { field: string; materialized: number; actual: number }[] =
        diffPlayerStats(materialized.stats, actual.stats).map((field) => ({
          field,
          materialized: materialized.stats[field as keyof PlayerStats],
          actual: actual.stats[field as keyof PlayerStats],
        }));
      const extraFields: [string, number, number][] = [
        ["difficultyMask", materialized.difficultyMask, actual.difficultyMask],
        ["totalScore", materialized.totalScore, actual.totalScore],
        ["bestCalm", materialized.bestByDifficulty.calm, actual.bestByDifficulty.calm],
        ["bestClassic", materialized.bestByDifficulty.classic, actual.bestByDifficulty.classic],
        ["bestBlitz", materialized.bestByDifficulty.blitz, actual.bestByDifficulty.blitz],
        ["gamesCalm", materialized.gamesByDifficulty.calm, actual.gamesByDifficulty.calm],
        ["gamesClassic", materialized.gamesByDifficulty.classic, actual.gamesByDifficulty.classic],
        ["gamesBlitz", materialized.gamesByDifficulty.blitz, actual.gamesByDifficulty.blitz],
        ["bestDaily", materialized.bestDaily, actual.bestDaily],
        ["gamesDaily", materialized.gamesDaily, actual.gamesDaily],
      ];
      for (const [field, materializedValue, actualValue] of extraFields) {
        if (materializedValue !== actualValue) {
          differences.push({ field, materialized: materializedValue, actual: actualValue });
        }
      }
      let repaired = false;
      if (args.repair && differences.length > 0) {
        // Optimistic concurrency: only overwrite the exact row we
        // compared. If a run landed concurrently (updated_at moved),
        // its incremental update wins and the next verify re-checks —
        // repair can never clobber a just-recorded run.
        const values = statsRowValues(identity, actual);
        const updated = await db
          .update(schema.playerStats)
          .set(values)
          .where(
            and(
              eq(schema.playerStats.playerKey, identity.key),
              eq(
                schema.playerStats.updatedAt,
                new Date(materialized.updatedAtMs),
              ),
            ),
          )
          .returning({ playerKey: schema.playerStats.playerKey });
        repaired = updated.length > 0;
        if (repaired) ctx.invalidateQueries();
      }
      return {
        matches: differences.length === 0,
        repaired,
        gamesChecked: actual.stats.games,
        checkedAt: new Date().toISOString(),
        differences,
      };
    },
  }),

  startRun: defineAction({
    description:
      "Starts a Starfall run session: issues a single-use token bound to the player, mode/difficulty and (for the daily) today's challenge date, condition and seed, counting the attempt immediately.",
    request: z.object({
      mode: z.enum(["standard", "daily"]).default("standard"),
      difficulty: difficulty.default("classic"),
    }),
    response: z.object({
      runToken: z.string(),
      mode: z.enum(["standard", "daily"]),
      difficulty,
      startedAt: z.string(),
      expiresAt: z.string(),
      challengeDate: z.string().nullable(),
      conditionId: z.string().nullable(),
      conditionName: z.string().nullable(),
      conditionTagline: z.string().nullable(),
      seed: z.number().nullable(),
      powerupCycleOffset: z.number().nullable(),
      attemptNumber: z.number(),
      /** Daily: true for the first started attempt of the day. */
      ranked: z.boolean(),
    }),
    async handler(ctx, args) {
      const identity = resolveIdentity(ctx);
      await claimLegacyRows(ctx, identity);
      const db = ctx.db<typeof schema>();
      const now = new Date();

      // Rate limit: session starts are cheap but not free; 30 per
      // 10 minutes per player is far above human restart behaviour.
      const [recent] = await db.all<{ n: number }>(sql`
        select count(*) as n from run_sessions
        where player_key = ${identity.key}
          and started_at > ${now.getTime() - 10 * 60 * 1000}`);
      if ((recent?.n ?? 0) >= 30) {
        throw new Error("Too many runs started in a row. Wait a moment and try again.");
      }
      // Storage hygiene: prune long-dead sessions (consumed results
      // are kept 30 days for idempotent retries; scores keep their
      // session reference regardless).
      try {
        await db.run(sql`
          delete from run_sessions
          where (consumed_at is null and expires_at < ${now.getTime() - 7 * 24 * 3600 * 1000})
             or (consumed_at is not null and consumed_at < ${now.getTime() - 30 * 24 * 3600 * 1000})`);
      } catch {
        // View-only access cannot start a savable run anyway; the
        // insert below surfaces that honestly.
      }

      const challenge = args.mode === "daily" ? todaysDailyChallenge(now) : null;
      const runDifficulty: Difficulty = challenge ? "classic" : args.difficulty;
      // Session lifetime: one hour, and for the daily no later than
      // 10 minutes after the challenge day resets — a run started
      // before midnight may finish just after it, but yesterday's
      // daily can never be started (or backfilled) today.
      let expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
      if (challenge) {
        const graceEnd = new Date(
          challengeResetAt(challenge.date).getTime() + 10 * 60 * 1000,
        );
        if (graceEnd < expiresAt) expiresAt = graceEnd;
      }

      let attemptNumber = 1;
      let ranked = false;
      if (challenge) {
        const [countRow] = await db.all<{ n: number }>(sql`
          select count(*) as n from run_sessions
          where player_key = ${identity.key} and mode = 'daily'
            and challenge_date = ${challenge.date}`);
        const [finishedRow] = await db.all<{ n: number }>(sql`
          select count(*) as n from scores
          where player_key = ${identity.key} and mode = 'daily'
            and challenge_date = ${challenge.date}`);
        const prior = Math.max(countRow?.n ?? 0, finishedRow?.n ?? 0);
        attemptNumber = prior + 1;
        ranked = prior === 0;
      }

      const tokenBytes = new Uint8Array(32);
      crypto.getRandomValues(tokenBytes);
      const runToken = [...tokenBytes]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const tokenHash = await sha256Hex(runToken);
      await db.insert(schema.runSessions).values({
        id: tokenHash,
        playerKey: identity.key,
        playerName: identity.name,
        playerIsOwner: identity.isOwner,
        mode: args.mode,
        difficulty: runDifficulty,
        challengeDate: challenge?.date ?? null,
        conditionId: challenge?.condition.id ?? null,
        seed: challenge?.seed ?? null,
        attemptNumber,
        ranked,
        startedAt: now,
        expiresAt,
      });
      ctx.invalidateQueries();
      return {
        runToken,
        mode: args.mode,
        difficulty: runDifficulty,
        startedAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
        challengeDate: challenge?.date ?? null,
        conditionId: challenge?.condition.id ?? null,
        conditionName: challenge?.condition.name ?? null,
        conditionTagline: challenge?.condition.tagline ?? null,
        seed: challenge?.seed ?? null,
        powerupCycleOffset: challenge?.powerupCycleOffset ?? null,
        attemptNumber,
        ranked,
      };
    },
  }),

  recordScore: defineAction({
    description:
      "Saves one finished Starfall run by consuming its single-use run session exactly once (idempotent on retry), after tight mathematical validation, atomically updating materialized stats and achievements.",
    request: z.object({
      runToken: z.string().min(32).max(128),
      idempotencyKey: z.string().min(8).max(128),
      score: z.number().int().min(0).max(1_000_000),
      starsCaught: z.number().int().min(0).max(100_000),
      bestCombo: z.number().int().min(0).max(100_000),
      durationSec: z.number().int().min(0).max(3600),
      difficulty,
      levelReached: z.number().int().min(1).max(10_000),
      cometsCaught: z.number().int().min(0).max(100_000),
      starsMissed: z.number().int().min(0).max(100_000),
      shardsHit: z.number().int().min(0).max(100_000),
      powerupsCollected: z.number().int().min(0).max(100_000),
      heartsLost: z.number().int().min(0).max(100_000),
      shieldBlocks: z.number().int().min(0).max(100_000),
      invulnerableBlocks: z.number().int().min(0).max(100_000),
      heartsGained: z.number().int().min(0).max(100_000),
      fullHeartBonuses: z.number().int().min(0).max(100_000),
      mode: z.enum(["standard", "daily"]).default("standard"),
      challengeDate: z.string().max(10).nullable().default(null),
      conditionId: z.string().max(64).nullable().default(null),
      unlockEvents: z
        .array(
          z.object({
            achievementId: z.string().max(64),
            elapsedMs: z.number().int().min(0).max(3_600_000),
            crossedAt: z.string().max(40),
          }),
        )
        .max(35)
        .default([]),
    }),
    response: recordScoreResponse,
    async handler(ctx, args): Promise<z.infer<typeof recordScoreResponse>> {
      const identity = resolveIdentity(ctx);
      await claimLegacyRows(ctx, identity);
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const tokenHash = await sha256Hex(args.runToken);
      const [session] = await db
        .select()
        .from(schema.runSessions)
        .where(eq(schema.runSessions.id, tokenHash))
        .limit(1);
      if (!session) {
        throw new Error(
          "That run wasn't started through the game, so it can't be saved. Start a new run and finish it to record a score.",
        );
      }
      if (session.playerKey !== identity.key) {
        throw new Error("That run session belongs to another player.");
      }

      const payloadHash = await sha256Hex(
        JSON.stringify([
          args.score, args.starsCaught, args.bestCombo, args.durationSec,
          args.difficulty, args.levelReached, args.cometsCaught,
          args.starsMissed, args.shardsHit, args.powerupsCollected,
          args.heartsLost, args.shieldBlocks, args.invulnerableBlocks,
          args.heartsGained, args.fullHeartBonuses, args.mode,
          args.challengeDate, args.conditionId,
        ]),
      );

      // Idempotent retry / replay handling.
      if (session.consumedAt) {
        if (
          session.idempotencyKey === args.idempotencyKey &&
          session.payloadHash === payloadHash &&
          session.resultJson
        ) {
          const stored = JSON.parse(session.resultJson) as z.infer<
            typeof recordScoreResponse
          >;
          return { ...stored, duplicate: true };
        }
        throw new Error("That run has already been saved and can't be submitted again.");
      }
      if (now.getTime() > session.expiresAt.getTime()) {
        throw new Error(
          session.mode === "daily"
            ? "That daily attempt expired before it was saved, so it can't count for its day. Start today's daily to play for rank."
            : "That run session expired before it was saved. Start a new run to record a score.",
        );
      }
      // The session is authoritative for mode/difficulty/day: a
      // submission claiming anything else is rejected, never
      // silently re-credited.
      if (args.mode !== session.mode || args.difficulty !== session.difficulty) {
        throw new Error("That submission doesn't match the run that was started.");
      }
      if (
        session.mode === "daily" &&
        (args.challengeDate !== session.challengeDate ||
          args.conditionId !== session.conditionId)
      ) {
        throw new Error("That submission doesn't match the daily challenge that was started.");
      }

      const challenge =
        session.mode === "daily" && session.challengeDate
          ? dailyChallengeForDate(session.challengeDate)
          : null;
      const rules: DifficultyRules = challenge
        ? dailyRules(challenge.condition)
        : DIFFICULTY_RULES[session.difficulty];
      const submission: RunSubmission = {
        score: args.score,
        starsCaught: args.starsCaught,
        bestCombo: args.bestCombo,
        durationSec: args.durationSec,
        levelReached: args.levelReached,
        cometsCaught: args.cometsCaught,
        starsMissed: args.starsMissed,
        shardsHit: args.shardsHit,
        powerupsCollected: args.powerupsCollected,
        heartsLost: args.heartsLost,
        shieldBlocks: args.shieldBlocks,
        invulnerableBlocks: args.invulnerableBlocks,
        heartsGained: args.heartsGained,
        fullHeartBonuses: args.fullHeartBonuses,
      };
      const validation = validateRun(
        submission,
        rules,
        {
          startedAtMs: session.startedAt.getTime(),
          expiresAtMs: session.expiresAt.getTime(),
          mode: session.mode,
          challenge,
        },
        now.getTime(),
      );
      if (!validation.ok) throw new Error(validation.reason);

      const storedMode = session.mode;
      const storedDate = session.challengeDate;
      const storedCondition = session.conditionId;
      const dailyCredited = storedMode === "daily";
      const run: RunRow = {
        score: args.score,
        starsCaught: args.starsCaught,
        bestCombo: args.bestCombo,
        durationSec: args.durationSec,
        difficulty: args.difficulty,
        levelReached: args.levelReached,
        cometsCaught: args.cometsCaught,
        starsMissed: args.starsMissed,
        shardsHit: args.shardsHit,
        powerupsCollected: args.powerupsCollected,
        mode: storedMode,
      };
      const accuracy = accuracyPercent(
        run.starsCaught,
        run.starsMissed,
        run.cometsCaught,
      );
      const gradeRank = gradeRankForRun(run);

      let previousDailyBest: number | null = null;
      if (dailyCredited && storedDate) {
        const [row] = await db.all<{ best: number | null }>(sql`
          select max(score) as best from scores
          where player_key = ${identity.key} and mode = 'daily'
            and challenge_date = ${storedDate}`);
        previousDailyBest = row?.best ?? null;
      }

      // The run insert, session consumption, materialized-stats
      // upsert and achievement unlock inserts commit in ONE atomic
      // batch. Unique indexes on run_session_id and
      // (player_key, idempotency_key) make concurrent duplicate
      // submissions fail cleanly; the retry loop then returns the
      // stored result for an idempotent retry.
      for (let attempt = 0; attempt < 3; attempt++) {
        const [freshSession] = await db
          .select()
          .from(schema.runSessions)
          .where(eq(schema.runSessions.id, tokenHash))
          .limit(1);
        if (freshSession?.consumedAt) {
          if (
            freshSession.idempotencyKey === args.idempotencyKey &&
            freshSession.payloadHash === payloadHash &&
            freshSession.resultJson
          ) {
            const stored = JSON.parse(freshSession.resultJson) as z.infer<
              typeof recordScoreResponse
            >;
            return { ...stored, duplicate: true };
          }
          throw new Error("That run has already been saved and can't be submitted again.");
        }

        const materialized = await ensurePlayerStats(ctx, identity);
        const previousBest =
          storedMode === "daily"
            ? materialized.bestDaily
            : materialized.bestByDifficulty[args.difficulty];
        const gamesBefore =
          storedMode === "daily"
            ? materialized.gamesDaily
            : materialized.gamesByDifficulty[args.difficulty];
        const projected = applyRunToStats(
          materialized.stats,
          materialized.difficultyMask,
          run,
        );
        const existing = await db
          .select({ achievementId: schema.achievements.achievementId })
          .from(schema.achievements)
          .where(eq(schema.achievements.playerKey, identity.key));
        const existingIds = new Set(existing.map((r) => r.achievementId));
        const predictedNew = evaluateAchievements(projected.stats).filter(
          (a) => a.unlocked && !existingIds.has(a.id),
        );

        // Validate client-reported exact crossings against the
        // session clock. End-of-run achievements must cross at the
        // finish; live-safe ones at their elapsed moment. Anything
        // implausible falls back to run-precision dating.
        const predictedById = new Map(predictedNew.map((a) => [a.id, a]));
        const exactById = new Map<string, { elapsedMs: number; crossedAt: Date }>();
        for (const event of args.unlockEvents) {
          const def = predictedById.get(event.achievementId);
          if (!def) continue;
          const crossedAt = new Date(event.crossedAt);
          if (Number.isNaN(crossedAt.getTime())) continue;
          const plausible = isPlausibleCrossing({
            elapsedMs: event.elapsedMs,
            crossedAtMs: crossedAt.getTime(),
            durationSec: args.durationSec,
            sessionStartedAtMs: session.startedAt.getTime(),
            nowMs: now.getTime(),
            endOfRunOnly: !LIVE_SAFE_METRICS.has(def.metric),
          });
          if (!plausible) continue;
          const prior = exactById.get(event.achievementId);
          if (!prior || event.elapsedMs < prior.elapsedMs) {
            exactById.set(event.achievementId, {
              elapsedMs: event.elapsedMs,
              crossedAt,
            });
          }
        }

        const [maxRow] = await db.all<{ maxId: number }>(
          sql`select coalesce(max(id), 0) as maxId from scores`,
        );
        const runId = (maxRow?.maxId ?? 0) + 1;
        const createdAt = new Date();

        const unlockValues = [];
        for (const def of predictedNew) {
          const exact = exactById.get(def.id);
          let unlockedAt: Date;
          let elapsedMs: number | null;
          let precision: "exact" | "run";
          if (exact) {
            unlockedAt = exact.crossedAt;
            elapsedMs = exact.elapsedMs;
            precision = "exact";
          } else {
            const derived = await db.get<{ unlockedAt: number | null }>(
              earliestUnlockSql(def, identity.key),
            );
            unlockedAt =
              derived?.unlockedAt != null
                ? new Date(derived.unlockedAt)
                : createdAt;
            elapsedMs = null;
            precision = "run";
          }
          unlockValues.push({
            def,
            values: {
              playerKey: identity.key,
              achievementId: def.id,
              unlockedAt,
              dateCorrected: true,
              unlockedElapsedMs: elapsedMs,
              unlockedRunId: runId,
              unlockPrecision: precision,
            },
          });
        }

        const isDaily = storedMode === "daily";
        const bit = isDaily ? 0 : difficultyBit(args.difficulty);
        const ps = schema.playerStats;
        const projectedMaterialized: MaterializedStats = {
          stats: projected.stats,
          difficultyMask: projected.difficultyMask,
          totalScore: materialized.totalScore + args.score,
          bestByDifficulty: isDaily
            ? materialized.bestByDifficulty
            : {
                ...materialized.bestByDifficulty,
                [args.difficulty]: Math.max(previousBest, args.score),
              },
          gamesByDifficulty: isDaily
            ? materialized.gamesByDifficulty
            : {
                ...materialized.gamesByDifficulty,
                [args.difficulty]: gamesBefore + 1,
              },
          bestDaily: isDaily
            ? Math.max(materialized.bestDaily, args.score)
            : materialized.bestDaily,
          gamesDaily: materialized.gamesDaily + (isDaily ? 1 : 0),
          updatedAtMs: createdAt.getTime(),
        };

        // Ranks are computed after insert; the stored result is
        // finalized below and written back to the session in a
        // follow-up update (the batch stores a placeholder that the
        // update replaces before any retry can read it in practice;
        // a crash between leaves resultJson null and a retry is
        // rejected as already-saved rather than double-counted).
        const statements: BatchItem<"sqlite">[] = [
          db.insert(schema.scores).values({
            id: runId,
            score: args.score,
            starsCaught: args.starsCaught,
            bestCombo: args.bestCombo,
            durationSec: args.durationSec,
            difficulty: args.difficulty,
            levelReached: args.levelReached,
            cometsCaught: args.cometsCaught,
            starsMissed: args.starsMissed,
            shardsHit: args.shardsHit,
            powerupsCollected: args.powerupsCollected,
            playerKey: identity.key,
            playerName: identity.name,
            playerIsOwner: identity.isOwner,
            mode: storedMode,
            challengeDate: storedDate,
            conditionId: storedCondition,
            heartsLost: args.heartsLost,
            shieldBlocks: args.shieldBlocks,
            invulnerableBlocks: args.invulnerableBlocks,
            heartsGained: args.heartsGained,
            fullHeartBonuses: args.fullHeartBonuses,
            runSessionId: tokenHash,
            idempotencyKey: args.idempotencyKey,
            rankedDaily: session.ranked,
            verified: true,
            createdAt,
          }),
          db
            .update(schema.runSessions)
            .set({
              consumedAt: createdAt,
              scoreId: runId,
              idempotencyKey: args.idempotencyKey,
              payloadHash,
            })
            .where(
              and(
                eq(schema.runSessions.id, tokenHash),
                sql`consumed_at is null`,
              ),
            ),
          db
            .insert(ps)
            .values(statsRowValues(identity, projectedMaterialized))
            .onConflictDoUpdate({
              target: ps.playerKey,
              set: {
                playerName: sql`coalesce(${identity.name}, ${ps.playerName})`,
                playerIsOwner: identity.isOwner,
                games: sql`${ps.games} + 1`,
                totalCaught: sql`${ps.totalCaught} + ${run.starsCaught}`,
                totalComets: sql`${ps.totalComets} + ${run.cometsCaught}`,
                totalPowerups: sql`${ps.totalPowerups} + ${run.powerupsCollected}`,
                totalDurationSec: sql`${ps.totalDurationSec} + ${run.durationSec}`,
                bestScore: sql`max(${ps.bestScore}, ${run.score})`,
                bestBlitzScore: sql`max(${ps.bestBlitzScore}, ${!isDaily && run.difficulty === "blitz" ? run.score : 0})`,
                bestCombo: sql`max(${ps.bestCombo}, ${run.bestCombo})`,
                maxCaughtInRun: sql`max(${ps.maxCaughtInRun}, ${run.starsCaught})`,
                maxCometsInRun: sql`max(${ps.maxCometsInRun}, ${run.cometsCaught})`,
                maxPowerupsInRun: sql`max(${ps.maxPowerupsInRun}, ${run.powerupsCollected})`,
                longestRunSec: sql`max(${ps.longestRunSec}, ${run.durationSec})`,
                longestCalmSec: sql`max(${ps.longestCalmSec}, ${!isDaily && run.difficulty === "calm" ? run.durationSec : 0})`,
                highestLevel: sql`max(${ps.highestLevel}, ${run.levelReached})`,
                bestAccuracy: sql`max(${ps.bestAccuracy}, ${run.starsCaught >= 20 ? accuracy : 0})`,
                bestAccuracy15: sql`max(${ps.bestAccuracy15}, ${run.starsCaught >= 15 ? accuracy : 0})`,
                untouchableCaught: sql`max(${ps.untouchableCaught}, ${run.shardsHit === 0 ? run.starsCaught : 0})`,
                bestGradeRank: sql`max(${ps.bestGradeRank}, ${gradeRank})`,
                difficultyMask: sql`${ps.difficultyMask} | ${bit}`,
                difficultiesPlayed: sql`(case when (${ps.difficultyMask} | ${bit}) & 1 then 1 else 0 end) + (case when (${ps.difficultyMask} | ${bit}) & 2 then 1 else 0 end) + (case when (${ps.difficultyMask} | ${bit}) & 4 then 1 else 0 end)`,
                totalScore: sql`${ps.totalScore} + ${run.score}`,
                bestCalm: sql`max(${ps.bestCalm}, ${!isDaily && run.difficulty === "calm" ? run.score : 0})`,
                bestClassic: sql`max(${ps.bestClassic}, ${!isDaily && run.difficulty === "classic" ? run.score : 0})`,
                bestBlitz: sql`max(${ps.bestBlitz}, ${!isDaily && run.difficulty === "blitz" ? run.score : 0})`,
                gamesCalm: sql`${ps.gamesCalm} + ${!isDaily && run.difficulty === "calm" ? 1 : 0}`,
                gamesClassic: sql`${ps.gamesClassic} + ${!isDaily && run.difficulty === "classic" ? 1 : 0}`,
                gamesBlitz: sql`${ps.gamesBlitz} + ${!isDaily && run.difficulty === "blitz" ? 1 : 0}`,
                bestDaily: sql`max(${ps.bestDaily}, ${isDaily ? run.score : 0})`,
                gamesDaily: sql`${ps.gamesDaily} + ${isDaily ? 1 : 0}`,
                updatedAt: createdAt,
              },
            }),
        ];
        // Chunked for D1's bound-variable cap (see
        // chunkByVariableBudget): a first big run unlocking 15+
        // achievements would otherwise exceed 100 variables in one
        // statement and roll back the whole save. The chunks stay
        // in this same atomic batch.
        for (const chunk of chunkByVariableBudget(
          unlockValues,
          ACHIEVEMENT_ROW_VARIABLES,
        )) {
          statements.push(
            db
              .insert(schema.achievements)
              .values(chunk.map((u) => u.values))
              .onConflictDoNothing()
              .returning({ achievementId: schema.achievements.achievementId }),
          );
        }

        let insertedUnlockIds: Set<string>;
        try {
          const [first, ...rest] = statements;
          if (!first) throw new Error("Couldn't save that run.");
          const results = (await db.batch([first, ...rest])) as unknown[];
          // Statements 0-2 are the run/session/stats writes; every
          // statement after that is an achievement-insert chunk.
          insertedUnlockIds = new Set(
            results
              .slice(3)
              .flatMap(
                (chunkResult) =>
                  (chunkResult as { achievementId: string }[] | undefined) ??
                  [],
              )
              .map((r) => r.achievementId),
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/unique|constraint/i.test(message) && attempt < 2) continue;
          throw error;
        }

        const rankRun = {
          score: args.score,
          bestCombo: args.bestCombo,
          accuracy,
          durationSec: args.durationSec,
          createdAt: createdAt.getTime(),
          id: runId,
        };
        // Rank is the player's per-player-best rank: if this run
        // didn't beat their previous best, rank that best instead.
        let effectiveRankRun = { ...rankRun, playerKey: identity.key };
        if (!isDaily && args.score < Math.max(materialized.bestByDifficulty.calm, materialized.bestByDifficulty.classic, materialized.bestByDifficulty.blitz)) {
          const [bestRow] = await db.all<LeaderboardRow>(sql`
            select ${BOARD_COLUMNS} from scores
            where mode = 'standard' and player_key = ${identity.key}
            order by score desc, best_combo desc, accuracy desc,
              duration_sec asc, created_at asc, id asc limit 1`);
          if (bestRow) {
            effectiveRankRun = {
              score: bestRow.score,
              bestCombo: bestRow.bestCombo,
              accuracy: Math.round(bestRow.accuracy),
              durationSec: bestRow.durationSec,
              createdAt: bestRow.createdAt,
              id: bestRow.id,
              playerKey: identity.key,
            };
          }
        }
        const leaderboardRank = isDaily
          ? null
          : await rankOfRun(ctx, { kind: "overall" }, effectiveRankRun);
        const dailyRank =
          dailyCredited && storedDate && session.ranked
            ? await rankOfRun(ctx, { kind: "daily", date: storedDate }, { ...rankRun, playerKey: identity.key })
            : null;
        const result: z.infer<typeof recordScoreResponse> = {
          id: runId,
          isNewBest: gamesBefore > 0 && args.score > previousBest,
          isFirstRunInDifficulty: gamesBefore === 0,
          best: Math.max(previousBest, args.score),
          previousBest,
          mode: storedMode,
          challengeDate: storedDate,
          conditionId: storedCondition,
          dailyCredited,
          isDailyBest:
            dailyCredited &&
            (previousDailyBest === null || args.score > previousDailyBest),
          dailyBest: dailyCredited
            ? Math.max(previousDailyBest ?? 0, args.score)
            : null,
          leaderboardRank,
          dailyRank,
          rankedDaily: session.ranked,
          attemptNumber: session.attemptNumber,
          duplicate: false,
          newAchievements: unlockValues
            .filter((u) => insertedUnlockIds.has(u.def.id))
            .map((u) =>
              summarize(
                u.def,
                u.values.unlockedElapsedMs,
                u.values.unlockPrecision,
              ),
            ),
        };
        // Persist the exact response for idempotent retries.
        await db
          .update(schema.runSessions)
          .set({ resultJson: JSON.stringify(result) })
          .where(eq(schema.runSessions.id, tokenHash));
        ctx.invalidateQueries();
        return result;
      }
      throw new Error("Couldn't save that run. Please try again.");
    },
  }),

  setDisplayName: defineAction({
    description:
      "Sets the player's leaderboard display name, updating their saved runs and stats so boards show the new name immediately.",
    request: z.object({ name: z.string().trim().min(1).max(24) }),
    response: z.object({ name: z.string() }),
    async handler(ctx, args) {
      const identity = resolveIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const name = args.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24);
      if (!name) throw new Error("Enter a display name first.");
      await db.batch([
        db
          .update(schema.scores)
          .set({ playerName: name })
          .where(eq(schema.scores.playerKey, identity.key)),
        db
          .update(schema.playerStats)
          .set({ playerName: name })
          .where(eq(schema.playerStats.playerKey, identity.key)),
        db
          .update(schema.runSessions)
          .set({ playerName: name })
          .where(eq(schema.runSessions.playerKey, identity.key)),
      ]);
      return { name };
    },
  }),
} satisfies ActionsModule;
