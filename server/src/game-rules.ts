// ---------------------------------------------------------------------------
// Starfall — shared numeric game rules (client engine + server validation).
//
// Pure module, no DOM/database imports, imported by both sides exactly
// like daily.ts: the difficulty numbers the engine plays with and the
// numbers the server validates a submitted run against are the same
// values by construction and cannot drift apart.
// ---------------------------------------------------------------------------

import type { DailyCondition } from "./daily";

export type DifficultyId = "calm" | "classic" | "blitz";

export interface DifficultyRules {
  lives: number;
  maxLives: number;
  baseSpeed: number;
  speedPerLevel: number;
  maxSpeedFactor: number;
  spawnMs: number;
  spawnFloorMs: number;
  shardGraceSec: number;
  shardChance: number;
  cometChance: number;
  maxShards: number;
  maxActive: number;
  scoreMultiplier: number;
  levelSeconds: number;
  powerupEverySec: number;
}

export const DIFFICULTY_RULES: Record<DifficultyId, DifficultyRules> = {
  calm: {
    lives: 5, maxLives: 6, baseSpeed: 118, speedPerLevel: 0.055,
    maxSpeedFactor: 1.9, spawnMs: 980, spawnFloorMs: 560, shardGraceSec: 7,
    shardChance: 0.1, cometChance: 0.15, maxShards: 1, maxActive: 6,
    scoreMultiplier: 1, levelSeconds: 24, powerupEverySec: 16,
  },
  classic: {
    lives: 3, maxLives: 5, baseSpeed: 152, speedPerLevel: 0.07,
    maxSpeedFactor: 2.3, spawnMs: 840, spawnFloorMs: 430, shardGraceSec: 4,
    shardChance: 0.16, cometChance: 0.18, maxShards: 2, maxActive: 9,
    scoreMultiplier: 1, levelSeconds: 20, powerupEverySec: 18,
  },
  blitz: {
    lives: 3, maxLives: 4, baseSpeed: 196, speedPerLevel: 0.08,
    maxSpeedFactor: 2.5, spawnMs: 660, spawnFloorMs: 340, shardGraceSec: 3,
    shardChance: 0.2, cometChance: 0.2, maxShards: 3, maxActive: 11,
    scoreMultiplier: 2, levelSeconds: 16, powerupEverySec: 20,
  },
};

/** Classic rules with a daily condition layered over them. */
export function dailyRules(condition: DailyCondition): DifficultyRules {
  const base = DIFFICULTY_RULES.classic;
  return {
    ...base,
    lives: base.lives + condition.livesDelta,
    maxLives: base.maxLives + condition.livesDelta,
    baseSpeed: base.baseSpeed * condition.speedFactor,
    spawnMs: base.spawnMs * condition.spawnFactor,
    spawnFloorMs: base.spawnFloorMs * condition.spawnFactor,
    shardChance: condition.shardChance,
    cometChance: condition.cometChance,
    powerupEverySec: condition.powerupEverySec,
    scoreMultiplier: 1,
  };
}

export const COUNTDOWN_SEC = 1.8;
export const COMBO_PER_MULTIPLIER = 8;
export const MAX_MULTIPLIER = 5;

/** Level at an elapsed play time (seconds). */
export function levelForElapsedSec(elapsedSec: number, rules: DifficultyRules): number {
  return 1 + Math.floor(Math.max(0, elapsedSec) / rules.levelSeconds);
}

/** Nominal spawn interval (ms) at a level, before jitter. */
export function spawnIntervalMsForLevel(level: number, rules: DifficultyRules): number {
  return Math.max(rules.spawnFloorMs, rules.spawnMs - (level - 1) * 55);
}

/** Shard probability at an elapsed time (grace period, then 8s ramp). */
export function shardChanceAt(elapsedSec: number, rules: DifficultyRules): number {
  const ramp = Math.max(0, Math.min(1, (elapsedSec - rules.shardGraceSec) / 8));
  return rules.shardChance * ramp;
}

/** Score multiplier for the catch that takes the streak to `combo`. */
export function multiplierForComboValue(combo: number): number {
  return Math.min(MAX_MULTIPLIER, 1 + Math.floor(Math.max(0, combo) / COMBO_PER_MULTIPLIER));
}
