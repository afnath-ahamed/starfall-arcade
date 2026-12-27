// ---------------------------------------------------------------------------
// Starfall — live (mid-run) achievement crossing detection.
//
// The server stays authoritative: unlocks are derived there from saved
// runs at run end. This module only decides when the client may *toast*
// during a run, and it is deliberately conservative — an achievement is
// toasted mid-run only when its condition is already irreversibly
// satisfied by prior history plus the current run so far, i.e. no future
// event in this run can un-satisfy it:
//
//   Live-safe (monotonic): score, streak, catches, comets, power-ups,
//   level, survival time, and lifetime totals built from those. Score
//   and counts only ever increase; elapsed time only grows; a best-ever
//   metric can only be beaten, never lowered, by the current run.
//
//   End-of-run only (never toasted live): final accuracy (a later miss
//   lowers it), flawless aim, untouchable (a later shard hit voids the
//   run), grade (depends on final score/accuracy/streak), games played
//   and difficulties played (only true once the run is finished and
//   saved — abandoning the run must not count). Those celebrate on the
//   game-over panel exactly as before. While they are still achievable
//   at the current pace, evaluateOnTrack below surfaces them as clearly
//   provisional "on track" indicators — never as unlocks — and they
//   clear the moment the condition is lost.
//
// One honest caveat, surfaced in the toast copy: a live toast means the
// threshold is crossed, but the unlock is banked when the run ends and
// is saved. Quitting to the menu discards the run, so the achievement
// stays locked and can be earned again next run.
//
// Baseline `current` values come from the server's catalog snapshot
// taken at (or, if it loads late, during) run start. For a locked
// achievement `current` is the exact prior metric value (it is only
// capped at the target once unlocked, and unlocked ones are excluded
// from the snapshot), so prior + current-run arithmetic is exact.
//
// Pure and DOM-free so the crossing rules can be unit-checked directly.
// ---------------------------------------------------------------------------

import type { DifficultyId } from "./config";

export type MetricKey =
  | "games"
  | "totalCaught"
  | "totalComets"
  | "totalPowerups"
  | "totalDurationSec"
  | "bestScore"
  | "bestBlitzScore"
  | "bestCombo"
  | "maxCaughtInRun"
  | "maxCometsInRun"
  | "maxPowerupsInRun"
  | "longestRunSec"
  | "longestCalmSec"
  | "highestLevel"
  | "bestAccuracy"
  | "bestAccuracy15"
  | "untouchableCaught"
  | "bestGradeRank"
  | "difficultiesPlayed";

/** A locked achievement from the server snapshot, as live checks need it. */
export interface LiveAchievement {
  id: string;
  name: string;
  description: string;
  tier: "bronze" | "silver" | "gold" | "platinum";
  glyph: string;
  metric: MetricKey;
  /** Prior-history metric value (exact, because the achievement is locked). */
  current: number;
  target: number;
  format: "number" | "time" | "percent" | "grade";
}

/** The current run's monotonic counters, as the engine tracks them. */
export interface RunSnapshot {
  score: number;
  bestCombo: number;
  caught: number;
  comets: number;
  powerups: number;
  elapsedSec: number;
  level: number;
  difficulty: DifficultyId;
  /** Missed golden stars so far (accuracy / flawless pace). */
  missed: number;
  /** Shard touches so far, including shield-blocked ones. */
  shardsHit: number;
}

/**
 * Metrics whose final value is already guaranteed by the run so far.
 * Everything not listed here is end-of-run-dependent (see header).
 */
const LIVE_SAFE: ReadonlySet<MetricKey> = new Set([
  "bestScore",
  "bestBlitzScore",
  "bestCombo",
  "maxCaughtInRun",
  "maxCometsInRun",
  "maxPowerupsInRun",
  "longestRunSec",
  "longestCalmSec",
  "highestLevel",
  "totalCaught",
  "totalComets",
  "totalPowerups",
  "totalDurationSec",
]);

export function isLiveSafe(metric: MetricKey): boolean {
  return LIVE_SAFE.has(metric);
}

/**
 * The metric value already guaranteed once this run is saved:
 * prior history combined with the current run. Returns null for
 * end-of-run-dependent metrics, which must never toast live.
 *
 * Time uses whole elapsed seconds: the saved duration is the rounded
 * elapsed time, which is never less than its floor, so crossing a
 * threshold at floor(elapsed) is genuinely irreversible.
 */
export function projectedValue(
  achievement: LiveAchievement,
  run: RunSnapshot,
): number | null {
  const prior = achievement.current;
  const elapsedWhole = Math.floor(run.elapsedSec);
  switch (achievement.metric) {
    // Best-single-run metrics: this run can only raise the best.
    case "bestScore":
      return Math.max(prior, run.score);
    case "bestBlitzScore":
      return run.difficulty === "blitz" ? Math.max(prior, run.score) : prior;
    case "bestCombo":
      return Math.max(prior, run.bestCombo);
    case "maxCaughtInRun":
      return Math.max(prior, run.caught);
    case "maxCometsInRun":
      return Math.max(prior, run.comets);
    case "maxPowerupsInRun":
      return Math.max(prior, run.powerups);
    case "longestRunSec":
      return Math.max(prior, elapsedWhole);
    case "longestCalmSec":
      return run.difficulty === "calm"
        ? Math.max(prior, elapsedWhole)
        : prior;
    case "highestLevel":
      return Math.max(prior, run.level);
    // Lifetime totals: prior total plus what this run has banked so far.
    case "totalCaught":
      return prior + run.caught;
    case "totalComets":
      return prior + run.comets;
    case "totalPowerups":
      return prior + run.powerups;
    case "totalDurationSec":
      return prior + elapsedWhole;
    // End-of-run-dependent: games, difficultiesPlayed, bestAccuracy,
    // bestAccuracy15, untouchableCaught, bestGradeRank.
    default:
      return null;
  }
}

export interface LiveCheckResult {
  /** Thresholds irreversibly crossed since the last check. */
  crossed: LiveAchievement[];
  /** Achievements newly within reach (≥80%) thanks to this run. */
  hints: { achievement: LiveAchievement; value: number }[];
}

/** Fraction of the target at which a "close" hint becomes worthwhile. */
export const HINT_FRACTION = 0.8;

/**
 * Compares the locked snapshot against the run so far.
 *
 * `toastedIds` / `hintedIds` are the caller's per-run dedupe sets; this
 * function only reads them (the caller records what it shows), so each
 * achievement toasts at most once and hints at most once per run.
 *
 * A hint fires only when this run actually moved the metric past the
 * hint line (projected > prior): an achievement that was already 90%
 * done before the run started does not nag at spawn, it just toasts
 * when crossed.
 */
export function checkLiveAchievements(
  locked: readonly LiveAchievement[],
  run: RunSnapshot,
  toastedIds: ReadonlySet<string>,
  hintedIds: ReadonlySet<string>,
): LiveCheckResult {
  const crossed: LiveAchievement[] = [];
  const hints: LiveCheckResult["hints"] = [];
  for (const achievement of locked) {
    if (toastedIds.has(achievement.id)) continue;
    const value = projectedValue(achievement, run);
    if (value === null) continue; // end-of-run-dependent: game over only
    if (value >= achievement.target) {
      crossed.push(achievement);
    } else if (
      !hintedIds.has(achievement.id) &&
      achievement.current < achievement.target * HINT_FRACTION &&
      value >= achievement.target * HINT_FRACTION
    ) {
      hints.push({ achievement, value });
    }
  }
  return { crossed, hints };
}

// ---------------------------------------------------------------------------
// On-track indicators for end-of-run achievements.
//
// These achievements cannot truthfully unlock before the run ends, but
// the player deserves to know while they are pacing toward one — and
// to see it vanish the instant a miss or shard hit voids it. An
// indicator appears only when the run is *currently* at the required
// pace with a meaningful sample (not merely when recovery is
// mathematically possible, which for accuracy/grade is almost always),
// and the UI labels it "On track", never "unlocked".
// ---------------------------------------------------------------------------

export interface OnTrackIndicator {
  achievement: LiveAchievement;
  /** Pace detail, e.g. "96% · 18/20 catches" or "Grade A pace". */
  detail: string;
}

const GRADE_LETTERS = ["D", "C", "B", "A", "S"] as const;

/**
 * Grade rank (D=0 … S=4) if the run ended right now. Mirrors
 * gradeForRun in logic.ts; kept here so this module stays standalone.
 */
export function projectedGradeRank(run: RunSnapshot): number {
  const stars = Math.max(0, run.caught - run.comets);
  const total = stars + run.missed;
  const accuracy = total === 0 ? 100 : Math.round((stars / total) * 100);
  const normalised = run.score / (run.difficulty === "blitz" ? 2 : 1);
  const points =
    normalised / 12 + accuracy * 0.55 + Math.min(run.bestCombo, 40) * 1.4;
  if (points >= 190) return 4;
  if (points >= 135) return 3;
  if (points >= 85) return 2;
  if (points >= 45) return 1;
  return 0;
}

/**
 * End-of-run achievements the current run is pacing toward. Pure:
 * the caller diffs successive results to announce entries/losses and
 * renders the list; an achievement absent from the result is not on
 * track, so indicators clear immediately when a condition is lost.
 */
export function evaluateOnTrack(
  locked: readonly LiveAchievement[],
  run: RunSnapshot,
): OnTrackIndicator[] {
  const stars = Math.max(0, run.caught - run.comets);
  const total = stars + run.missed;
  const accuracy = total === 0 ? 100 : Math.round((stars / total) * 100);
  const gradeRank = projectedGradeRank(run);
  const indicators: OnTrackIndicator[] = [];
  // Only the highest grade target paced toward is shown (S pace also
  // implies A pace; listing both would be noise).
  const gradeTargets = locked
    .filter((a) => a.metric === "bestGradeRank" && gradeRank >= a.target)
    .map((a) => a.target);
  const topGradeTarget = gradeTargets.length > 0 ? Math.max(...gradeTargets) : -1;

  for (const achievement of locked) {
    switch (achievement.metric) {
      case "bestAccuracy":
        // Sharp Eyes pace: at/above 90% with at least half the
        // qualifying catches banked.
        if (accuracy >= achievement.target && run.caught >= 10) {
          indicators.push({
            achievement,
            detail: `${accuracy}% · ${run.caught}/20 catches`,
          });
        }
        break;
      case "bestAccuracy15":
        // Flawless pace: no misses yet, over half the catches banked.
        // The first missed star removes this immediately.
        if (run.missed === 0 && run.caught >= 8) {
          indicators.push({
            achievement,
            detail: `${run.caught}/15 · no misses`,
          });
        }
        break;
      case "untouchableCaught":
        // Untouchable pace: no shard touches (shield-blocked touches
        // count, matching the server metric), half the catches banked.
        if (run.shardsHit === 0 && run.caught >= 10) {
          indicators.push({
            achievement,
            detail: `${run.caught}/${achievement.target} · no shard hits`,
          });
        }
        break;
      case "bestGradeRank":
        if (
          achievement.target === topGradeTarget &&
          run.caught >= 15
        ) {
          indicators.push({
            achievement,
            detail: `Grade ${GRADE_LETTERS[gradeRank] ?? "D"} pace`,
          });
        }
        break;
      default:
        break;
    }
  }
  return indicators;
}

/**
 * End-of-run achievements satisfied by a finished run, for exact
 * crossing capture: their condition only becomes true when the run
 * ends, so the finish moment is their true crossing moment. The
 * server re-derives unlocks from the saved run and only honours
 * events for achievements that genuinely unlock.
 */
export function satisfiedAtFinish(
  locked: readonly LiveAchievement[],
  run: RunSnapshot,
): LiveAchievement[] {
  const stars = Math.max(0, run.caught - run.comets);
  const total = stars + run.missed;
  const accuracy = total === 0 ? 100 : Math.round((stars / total) * 100);
  const gradeRank = projectedGradeRank(run);
  return locked.filter((a) => {
    switch (a.metric) {
      case "bestAccuracy":
        return run.caught >= 20 && accuracy >= a.target;
      case "bestAccuracy15":
        return run.caught >= 15 && accuracy >= a.target;
      case "untouchableCaught":
        return run.shardsHit === 0 && run.caught >= a.target;
      case "bestGradeRank":
        return gradeRank >= a.target;
      case "games":
        // This finished run is the (prior + 1)th game.
        return a.current + 1 >= a.target;
      case "difficultiesPlayed":
        // Prior distinct count is `current`; this run may add one.
        // The server validates, so reporting when it *might* complete
        // the set is safe — a non-unlock event is ignored there.
        return a.current + 1 >= a.target;
      default:
        return false;
    }
  });
}
