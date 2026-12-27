// ---------------------------------------------------------------------------
// Starfall — server-side run validation ("competitive-proof" layer).
//
// A run session token (issued by startRun, consumed exactly once by
// recordScore) proves a run was started by this player, in this mode,
// at a server-recorded time, and submitted once inside its window.
// This module proves the submitted summary is *physically possible*
// under the shared game rules:
//
//   * level matches duration for the difficulty/condition;
//   * caught + missed + shard touches cannot exceed what could spawn
//     in that duration (for the daily: what the seeded schedule
//     actually spawned — an exact count, not an estimate);
//   * comet / shard / power-up counts respect their spawn frequencies
//     (exact schedule counts for the daily; generous binomial bounds
//     for standard modes' random sky);
//   * the score lies inside the feasible range for the exact
//     star/comet mix, streak cap and number of streak breaks — the
//     multiplier sequence is reconstructed, not just capped;
//   * heart accounting closes exactly: every missed star / shard touch
//     either lost a heart, was shield-blocked, or was
//     invulnerability-blocked, and hearts lost = starting hearts +
//     heart pickups gained, ending at zero.
//
// Honest residual trust boundary: this proves possibility, timing and
// single submission. It does not prove the inputs were human — a
// scripted client that starts a session, waits out a plausible
// duration, and submits a feasible summary is indistinguishable from
// a good player without full server-side input replay, which this
// game deliberately does not do. What is prevented: impossible runs,
// replay/duplicate farming, backdated or backfilled dailies, forged
// unlock moments, and crediting a run to the wrong mode/day/player.
// ---------------------------------------------------------------------------

import {
  COUNTDOWN_SEC,
  levelForElapsedSec,
  multiplierForComboValue,
  shardChanceAt,
  spawnIntervalMsForLevel,
  type DifficultyRules,
} from "./game-rules";
import { dailySpawnSchedule, type DailyChallenge } from "./daily";

export interface RunSubmission {
  score: number;
  starsCaught: number;
  bestCombo: number;
  durationSec: number;
  levelReached: number;
  cometsCaught: number;
  starsMissed: number;
  shardsHit: number;
  powerupsCollected: number;
  heartsLost: number;
  shieldBlocks: number;
  invulnerableBlocks: number;
  heartsGained: number;
  fullHeartBonuses: number;
}

export interface SessionFacts {
  startedAtMs: number;
  expiresAtMs: number;
  mode: "standard" | "daily";
  /** Daily only: the challenge bound to the session at start. */
  challenge: DailyChallenge | null;
}

export type ValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

const fail = (reason: string): ValidationResult => ({ ok: false, reason });

/** Multiplier-slot counts for one streak segment of `length` catches. */
function segmentSlots(length: number): number[] {
  // Catch i (1-based) in a segment scores at multiplierForComboValue(i):
  // catches 1–7 ×1, 8–15 ×2, 16–23 ×3, 24–31 ×4, 32+ ×5.
  const counts = [0, 0, 0, 0, 0];
  for (let mult = 1; mult <= 5; mult++) {
    const lo = mult === 1 ? 1 : (mult - 1) * 8;
    const hi = mult === 5 ? length : Math.min(length, mult * 8 - 1);
    counts[mult - 1] = Math.max(0, hi - lo + 1);
  }
  return counts;
}

function slotsForSegments(lengths: number[]): number[] {
  const total = [0, 0, 0, 0, 0];
  for (const length of lengths) {
    const slots = segmentSlots(length);
    for (let i = 0; i < 5; i++) total[i] = (total[i] ?? 0) + (slots[i] ?? 0);
  }
  return total;
}

/**
 * Feasible [min, max] catch-score (before mode multiplier and full-
 * heart bonuses) for `caught` catches of which `comets` are comets,
 * with no streak segment longer than `bestCombo` and at most
 * `breaks + 1` segments. Returns null when the streak shape itself is
 * impossible (more catches than the segments can hold).
 *
 * Max: concentrate catches into the longest allowed segments (the
 * multiplier curve rewards concentration) and put comets on the
 * highest-multiplier slots. Min: one segment must reach bestCombo
 * (it is the recorded best), the rest spread as evenly as possible
 * over the remaining segments, comets on the lowest slots.
 */
export function feasibleCatchScoreRange(
  caught: number,
  comets: number,
  bestCombo: number,
  breaks: number,
): { min: number; max: number } | null {
  if (caught === 0) return bestCombo === 0 ? { min: 0, max: 0 } : null;
  if (bestCombo < 1 || bestCombo > caught) return null;
  const maxSegments = breaks + 1;
  if (caught > bestCombo * maxSegments) return null;
  if (breaks === 0 && bestCombo !== caught) return null;
  const stars = caught - comets;

  // --- maximum ---
  const maxLengths: number[] = [];
  let remaining = caught;
  while (remaining > 0) {
    const length = Math.min(bestCombo, remaining);
    maxLengths.push(length);
    remaining -= length;
  }
  const maxSlots = slotsForSegments(maxLengths);
  let max = 0;
  let cometsLeft = comets;
  let starsLeft = stars;
  for (let mult = 5; mult >= 1; mult--) {
    const slots = maxSlots[mult - 1] ?? 0;
    const cometSlots = Math.min(slots, cometsLeft);
    const starSlots = Math.min(slots - cometSlots, starsLeft);
    max += mult * (25 * cometSlots + 10 * starSlots);
    cometsLeft -= cometSlots;
    starsLeft -= starSlots;
  }

  // --- minimum ---
  const minLengths = [bestCombo];
  let rest = caught - bestCombo;
  const extraSegments = Math.min(breaks, rest);
  if (extraSegments > 0) {
    const base = Math.floor(rest / extraSegments);
    const extra = rest % extraSegments;
    for (let i = 0; i < extraSegments; i++) {
      minLengths.push(base + (i < extra ? 1 : 0));
    }
    rest = 0;
  }
  if (rest > 0) return null; // cannot place catches within the cap
  const minSlots = slotsForSegments(minLengths);
  let min = 0;
  cometsLeft = comets;
  starsLeft = stars;
  for (let mult = 1; mult <= 5; mult++) {
    const slots = minSlots[mult - 1] ?? 0;
    const cometSlots = Math.min(slots, cometsLeft);
    const starSlots = Math.min(slots - cometSlots, starsLeft);
    min += mult * (25 * cometSlots + 10 * starSlots);
    cometsLeft -= cometSlots;
    starsLeft -= starSlots;
  }
  return { min, max };
}

/** Upper bound on regular spawns in `durationSec` (fastest jitter). */
export function maxRegularSpawns(durationSec: number, rules: DifficultyRules): number {
  // Integrate the spawn rate at minimum jitter (×0.75 interval);
  // slow-mo only ever delays spawns, and the on-screen cap only ever
  // postpones them, so this is a true ceiling. +2 for the initial
  // spawn and boundary effects.
  let count = 2;
  const step = 0.25;
  for (let t = 0; t < durationSec; t += step) {
    const level = levelForElapsedSec(t, rules);
    const intervalSec = (spawnIntervalMsForLevel(level, rules) / 1000) * 0.75;
    count += step / intervalSec;
  }
  return Math.floor(count);
}

/** Generous binomial ceiling: mean + 6σ + slack, capped by spawns. */
function frequencyCeiling(spawns: number, probability: number): number {
  if (probability <= 0) return 0;
  const mean = spawns * probability;
  const sigma = Math.sqrt(spawns * probability * (1 - probability));
  return Math.min(spawns, Math.ceil(mean + 6 * sigma + 5));
}

/** Max power-ups that could spawn (fastest timer) in the duration. */
function maxPowerupSpawns(
  durationSec: number,
  rules: DifficultyRules,
  mode: "standard" | "daily",
): number {
  const firstAt = mode === "daily" ? rules.powerupEverySec * 0.7 : 14;
  if (durationSec < firstAt) return 0;
  return 1 + Math.floor((durationSec - firstAt) / (rules.powerupEverySec * 0.85));
}

/**
 * Validates one submitted run against its session and the rules.
 * `nowMs` is the server submission time.
 */
export function validateRun(
  run: RunSubmission,
  rules: DifficultyRules,
  session: SessionFacts,
  nowMs: number,
): ValidationResult {
  const duration = run.durationSec;

  // --- session window -------------------------------------------------
  if (nowMs > session.expiresAtMs) {
    return fail("This run session has expired. Start a new run to save a score.");
  }
  const wallSec = (nowMs - session.startedAtMs) / 1000;
  // Play time cannot exceed real time since the session started, minus
  // the countdown (pauses only make wall time longer). durationSec is
  // rounded elapsed, hence the tolerance.
  if (duration > wallSec - COUNTDOWN_SEC + 2.5) {
    return fail("That run lasted longer than the time since it started.");
  }
  if (duration < 0 || duration > 3600) return fail("Run duration is out of range.");

  // --- level vs duration ----------------------------------------------
  // Elapsed was in [duration-0.5, duration+0.5]; the level must match
  // some elapsed in that window.
  const levelLo = levelForElapsedSec(Math.max(0, duration - 0.5), rules);
  const levelHi = levelForElapsedSec(duration + 0.5, rules);
  if (run.levelReached < levelLo || run.levelReached > levelHi) {
    return fail("Level reached doesn't match the run duration.");
  }

  // --- basic cross-field shape ----------------------------------------
  if (run.cometsCaught > run.starsCaught) return fail("Comets cannot exceed catches.");
  if (run.bestCombo > run.starsCaught) return fail("Best streak cannot exceed catches.");

  // --- heart accounting (exact) ---------------------------------------
  const breaks = run.starsMissed + run.shardsHit;
  const accountedBreaks =
    run.heartsLost + run.shieldBlocks + run.invulnerableBlocks;
  if (breaks !== accountedBreaks) {
    return fail("Heart accounting doesn't close for this run.");
  }
  // The run ends exactly when hearts reach zero.
  if (run.heartsLost !== rules.lives + run.heartsGained) {
    return fail("Hearts lost don't match the hearts this run started and gained.");
  }
  if (run.heartsGained + run.fullHeartBonuses > run.powerupsCollected) {
    return fail("Heart pickups cannot exceed power-ups collected.");
  }
  if (run.shieldBlocks > run.powerupsCollected) {
    return fail("Shield blocks cannot exceed power-ups collected.");
  }

  // --- spawn feasibility ----------------------------------------------
  if (session.mode === "daily" && session.challenge) {
    // Exact: count what the seeded schedule had spawned by the time
    // the run ended (small tolerance for rounding at the boundary).
    const schedule = dailySpawnSchedule(session.challenge);
    const horizon = duration + 1;
    const regular = schedule.regular.filter((e) => e.atSec <= horizon);
    const powerups = schedule.powerups.filter((e) => e.atSec <= horizon);
    const scheduledComets = regular.filter((e) => e.kind === "comet").length;
    const scheduledShards = regular.filter((e) => e.kind === "shard").length;
    const scheduledHearts = powerups.filter((e) => e.kind === "heart").length;
    const scheduledShields = powerups.filter((e) => e.kind === "shield").length;
    if (run.starsCaught + run.starsMissed + run.shardsHit > regular.length) {
      return fail("More items resolved than the daily sky spawned.");
    }
    if (run.cometsCaught > scheduledComets) {
      return fail("More comets caught than the daily sky spawned.");
    }
    if (run.shardsHit > scheduledShards) {
      return fail("More shards hit than the daily sky spawned.");
    }
    if (run.powerupsCollected > powerups.length) {
      return fail("More power-ups collected than the daily sky spawned.");
    }
    if (run.heartsGained + run.fullHeartBonuses > scheduledHearts) {
      return fail("More heart pickups than the daily sky spawned.");
    }
    if (run.shieldBlocks > scheduledShields) {
      return fail("More shield blocks than the daily sky spawned.");
    }
  } else {
    const spawns = maxRegularSpawns(duration, rules);
    if (run.starsCaught + run.starsMissed + run.shardsHit > spawns) {
      return fail("More items resolved than could have spawned in that time.");
    }
    if (run.cometsCaught > frequencyCeiling(spawns, rules.cometChance)) {
      return fail("More comets caught than this sky could produce.");
    }
    // Average shard probability over the run (grace + ramp included).
    let shardProbSum = 0;
    const samples = Math.max(1, Math.floor(duration));
    for (let t = 0; t < samples; t++) shardProbSum += shardChanceAt(t, rules);
    const avgShardProb = duration > 0 ? shardProbSum / samples : 0;
    if (run.shardsHit > frequencyCeiling(spawns, avgShardProb)) {
      return fail("More shards hit than this sky could produce.");
    }
    const powerupSpawns = maxPowerupSpawns(duration, rules, session.mode);
    if (run.powerupsCollected > powerupSpawns) {
      return fail("More power-ups collected than could have spawned.");
    }
    // Power-ups cycle through four kinds, so hearts/shields are at
    // most a quarter of spawns (plus cycle-boundary slack).
    const cycleCeiling = Math.ceil(powerupSpawns / 4) + 1;
    if (run.heartsGained + run.fullHeartBonuses > cycleCeiling) {
      return fail("More heart pickups than could have spawned.");
    }
    if (run.shieldBlocks > cycleCeiling) {
      return fail("More shield blocks than could have spawned.");
    }
  }

  // --- score feasibility (exact range for the mix) --------------------
  const range = feasibleCatchScoreRange(
    run.starsCaught,
    run.cometsCaught,
    run.bestCombo,
    breaks,
  );
  if (!range) return fail("Streak shape is impossible for this run.");
  const bonus = run.fullHeartBonuses * 50;
  const minScore = (range.min + bonus) * rules.scoreMultiplier;
  const maxScore = (range.max + bonus) * rules.scoreMultiplier;
  if (run.score < minScore || run.score > maxScore) {
    return fail("Score is outside the range this run could have earned.");
  }
  // Every scoring event is a multiple of 5 (× mode multiplier).
  if (run.score % (5 * rules.scoreMultiplier) !== 0) {
    return fail("Score isn't a value this game can produce.");
  }
  return { ok: true };
}

/**
 * Whether a client-reported exact unlock crossing is consistent with
 * the session: elapsed inside the run, wall clock at/after
 * session-start + countdown + elapsed (pauses only push it later),
 * not in the future, and — for end-of-run achievements — at the
 * finish, not mid-run.
 */
export function isPlausibleCrossing(args: {
  elapsedMs: number;
  crossedAtMs: number;
  durationSec: number;
  sessionStartedAtMs: number;
  nowMs: number;
  endOfRunOnly: boolean;
}): boolean {
  const { elapsedMs, crossedAtMs, durationSec } = args;
  if (elapsedMs < 0 || elapsedMs > durationSec * 1000 + 1000) return false;
  if (args.endOfRunOnly && elapsedMs < durationSec * 1000 - 1500) return false;
  const earliest =
    args.sessionStartedAtMs + COUNTDOWN_SEC * 1000 + elapsedMs - 2500;
  if (crossedAtMs < earliest) return false;
  if (crossedAtMs > args.nowMs + 30_000) return false;
  return true;
}

export { multiplierForComboValue };
