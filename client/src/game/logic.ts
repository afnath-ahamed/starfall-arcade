// ---------------------------------------------------------------------------
// Starfall — pure game rules.
//
// No DOM, no React, no randomness of its own (callers pass rolls in), so
// every rule here can be unit-checked in isolation: scoring, multipliers,
// levels, spawn tables, difficulty curves and collision geometry.
// ---------------------------------------------------------------------------

import {
  COMBO_PER_MULTIPLIER,
  MAX_MULTIPLIER,
  type Difficulty,
  type ItemKind,
} from "./config";

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Score multiplier for a streak: ×1, then +1 every 8 catches, capped ×5. */
export function multiplierForCombo(combo: number): number {
  return Math.min(MAX_MULTIPLIER, 1 + Math.floor(Math.max(0, combo) / COMBO_PER_MULTIPLIER));
}

/** Progress (0–1) through the current streak toward the next multiplier. */
export function comboProgress(combo: number): number {
  if (multiplierForCombo(combo) >= MAX_MULTIPLIER) return 1;
  return (combo % COMBO_PER_MULTIPLIER) / COMBO_PER_MULTIPLIER;
}

/** Catches still needed to raise the multiplier (0 when already at ×5). */
export function catchesToNextMultiplier(combo: number): number {
  if (multiplierForCombo(combo) >= MAX_MULTIPLIER) return 0;
  return COMBO_PER_MULTIPLIER - (combo % COMBO_PER_MULTIPLIER);
}

export function levelForElapsed(elapsedSec: number, difficulty: Difficulty): number {
  return 1 + Math.floor(Math.max(0, elapsedSec) / difficulty.levelSeconds);
}

/**
 * Points for catching an item, given the streak *after* this catch.
 * Stars 10, comets 25, scaled by streak multiplier and mode multiplier.
 */
export function pointsFor(kind: ItemKind, comboAfterCatch: number, difficulty: Difficulty): number {
  const base = kind === "comet" ? 25 : kind === "star" ? 10 : 0;
  return base * multiplierForCombo(comboAfterCatch) * difficulty.scoreMultiplier;
}

/** Bonus when a heart power-up is caught at full hearts. */
export function fullHeartBonus(difficulty: Difficulty): number {
  return 50 * difficulty.scoreMultiplier;
}

/**
 * Which regular item a spawn roll (0–1) produces. Shards are impossible
 * during the warm-up grace period and ramp in over the next 8 seconds, so
 * the sky never opens with a hazard. Comets keep a constant share — in the
 * old build they silently took the shard's share early (30% comets), which
 * made the opening seconds score-inflated and inconsistent.
 */
export function pickSpawnKind(roll: number, elapsedSec: number, difficulty: Difficulty): ItemKind {
  const ramp = clamp((elapsedSec - difficulty.shardGraceSec) / 8, 0, 1);
  const shardChance = difficulty.shardChance * ramp;
  if (roll < shardChance) return "shard";
  if (roll < shardChance + difficulty.cometChance) return "comet";
  return "star";
}

/** Milliseconds until the next spawn at this level (before jitter). */
export function spawnIntervalMs(level: number, difficulty: Difficulty): number {
  const ramped = difficulty.spawnMs - (level - 1) * 55;
  return Math.max(difficulty.spawnFloorMs, ramped);
}

/**
 * Fall speed (px/s) for an item kind at this level, before per-item jitter.
 * Comets fall 35% faster (they are the bonus), power-ups drift slowly so
 * they can be aimed for, shards match stars so dodging stays readable.
 */
export function fallSpeed(kind: ItemKind, level: number, difficulty: Difficulty): number {
  const factor = Math.min(
    difficulty.maxSpeedFactor,
    1 + (level - 1) * difficulty.speedPerLevel,
  );
  const base = difficulty.baseSpeed * factor;
  if (kind === "comet") return base * 1.35;
  if (kind === "shield" || kind === "heart" || kind === "slow" || kind === "magnet") {
    return base * 0.62;
  }
  return base;
}

export function itemRadius(kind: ItemKind): number {
  switch (kind) {
    case "comet":
      return 13;
    case "shard":
      return 15;
    case "star":
      return 17;
    default:
      return 16; // power-ups
  }
}

/**
 * Swept collision: does the segment (x0,y0)→(x1,y1) that an item travelled
 * this frame pass within `radius` of the orb centre (cx,cy)?
 *
 * The old build tested only the item's end-of-frame position. A late-game
 * comet moves ~36px per frame at 20fps, comparable to the catch radius, so
 * it could tunnel straight through the orb without registering.
 */
export function sweptCircleHit(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  radius: number,
): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : clamp(((cx - x0) * dx + (cy - y0) * dy) / lenSq, 0, 1);
  const px = x0 + dx * t - cx;
  const py = y0 + dy * t - cy;
  return px * px + py * py <= radius * radius;
}

/**
 * Star accuracy: stars caught / (stars caught + stars missed).
 * Comets are bonus-only and excluded from both sides (counting them
 * inflated accuracy). `caught` includes comets.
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
 * Relative swept collision: both the item and the orb moved this
 * frame, so test the item's path in the orb's frame — segment
 * (itemPrev-orbPrev) → (item-orb) against a circle at the origin.
 * Sweeping only the item (the old test) let a fast pointer swipe
 * tunnel the orb through shards and stars alike.
 */
export function relativeSweptHit(
  itemPrevX: number,
  itemPrevY: number,
  itemX: number,
  itemY: number,
  orbPrevX: number,
  orbPrevY: number,
  orbX: number,
  orbY: number,
  radius: number,
): boolean {
  return sweptCircleHit(
    itemPrevX - orbPrevX,
    itemPrevY - orbPrevY,
    itemX - orbX,
    itemY - orbY,
    0,
    0,
    radius,
  );
}

export type Grade = "S" | "A" | "B" | "C" | "D";

/**
 * End-of-run grade from score (normalised by the mode's score multiplier),
 * accuracy and best streak. Deliberately forgiving at the bottom: finishing
 * a run at all should never feel like a failing mark.
 */
export function gradeForRun(
  score: number,
  accuracy: number,
  bestCombo: number,
  difficulty: Difficulty,
): Grade {
  const normalised = score / difficulty.scoreMultiplier;
  const points =
    normalised / 12 + accuracy * 0.55 + Math.min(bestCombo, 40) * 1.4;
  if (points >= 190) return "S";
  if (points >= 135) return "A";
  if (points >= 85) return "B";
  if (points >= 45) return "C";
  return "D";
}

/** 75 → "1:15". */
export function formatTime(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
