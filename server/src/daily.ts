// ---------------------------------------------------------------------------
// Starfall — daily challenge definition (shared client + server).
//
// This module is deliberately pure (no DOM, no database, no server-only
// imports) so the client engine and the server actions import the exact
// same code: the challenge a player sees, the seeded spawn sequence the
// engine plays, and the condition the server validates a saved daily
// run against can never drift apart.
//
// Date boundary: a challenge day runs midnight-to-midnight in
// Asia/Colombo (the player's timezone), regardless of where a viewer
// of a shared Space happens to be. Everyone who opens the game on the
// same Colombo date gets the same condition and the same seeded spawn
// sequence. A run belongs to the date on its server-issued run session
// (see actions.ts startRun): credit is tied to when the run *started*,
// with a bounded finish grace after midnight, so a missed day can never
// be backfilled by starting a run the next day.
// ---------------------------------------------------------------------------

import {
  dailyRules,
  levelForElapsedSec,
  shardChanceAt,
  spawnIntervalMsForLevel,
} from "./game-rules";

export const DAILY_TIMEZONE = "Asia/Colombo";

/** Sri Lanka has kept a fixed UTC+05:30 offset since 2006 (no DST). */
const COLOMBO_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** The Asia/Colombo calendar date (YYYY-MM-DD) containing `instant`. */
export function challengeDateFor(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DAILY_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** True for a real calendar date in YYYY-MM-DD form. */
export function isChallengeDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y = 0, m = 0, d = 0] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

/** `date` shifted by whole days (YYYY-MM-DD in, YYYY-MM-DD out). */
export function addChallengeDays(date: string, delta: number): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + delta));
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${mm}-${dd}`;
}

/** The instant the next challenge day begins (midnight Asia/Colombo). */
export function challengeResetAt(date: string): Date {
  const next = addChallengeDays(date, 1);
  const [y = 1970, m = 1, d = 1] = next.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - COLOMBO_OFFSET_MS);
}

/**
 * Legacy helper retained for compatibility checks: whether `date` is
 * today or yesterday at `now`. Daily *credit* no longer uses this —
 * it is bound to the run session's start date (see actions.ts), which
 * is what actually prevents backfilling a missed day.
 */
export function isCreditableChallengeDate(date: string, now: Date): boolean {
  if (!isChallengeDate(date)) return false;
  const today = challengeDateFor(now);
  return date === today || date === addChallengeDays(today, -1);
}

// --- Deterministic RNG ----------------------------------------------------

/** FNV-1a hash with an avalanche finaliser; stable across runtimes. */
export function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  return hash >>> 0;
}

/**
 * mulberry32: a small, fast, seedable PRNG. The same seed always
 * produces the same sequence in [0, 1), on every device and runtime,
 * which is what makes the daily spawn sequence identical for everyone.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Independent RNG stream derived from the challenge seed. Gameplay
 * spawns and power-up timing use separate streams so one can never
 * shift the other's sequence when play diverges.
 */
export function dailyStreamRng(seed: number, stream: string): () => number {
  return createSeededRng(hashSeed(`${seed}:${stream}`));
}

// --- Conditions -----------------------------------------------------------

/**
 * A day's sky condition: modifiers layered over Classic difficulty.
 * Score multiplier is always ×1 in the daily, so scores stay
 * comparable within the day and the server's earnable-score validation
 * needs no special case.
 */
export interface DailyCondition {
  id: string;
  name: string;
  tagline: string;
  /** Hearts added to (or removed from) Classic's three. */
  livesDelta: number;
  /** Fall-speed multiplier over Classic. */
  speedFactor: number;
  /** Spawn-interval multiplier over Classic (<1 = denser sky). */
  spawnFactor: number;
  shardChance: number;
  cometChance: number;
  /** Roughly one power-up every this many seconds. */
  powerupEverySec: number;
}

export const DAILY_CONDITIONS: DailyCondition[] = [
  {
    id: "comet-shower",
    name: "Comet Shower",
    tagline: "Comets everywhere — chase the bonus, mind the shards.",
    livesDelta: 0,
    speedFactor: 1.05,
    spawnFactor: 1,
    shardChance: 0.12,
    cometChance: 0.32,
    powerupEverySec: 18,
  },
  {
    id: "shard-storm",
    name: "Shard Storm",
    tagline: "A rose-tinted sky and an extra heart. Dodge well.",
    livesDelta: 1,
    speedFactor: 0.95,
    spawnFactor: 1,
    shardChance: 0.24,
    cometChance: 0.18,
    powerupEverySec: 16,
  },
  {
    id: "powerup-rain",
    name: "Power-up Rain",
    tagline: "Shields, hearts, slow-mo and magnets, twice as often.",
    livesDelta: 0,
    speedFactor: 1,
    spawnFactor: 1.05,
    shardChance: 0.14,
    cometChance: 0.16,
    powerupEverySec: 9,
  },
  {
    id: "swift-sky",
    name: "Swift Sky",
    tagline: "Everything falls faster. An extra heart for courage.",
    livesDelta: 1,
    speedFactor: 1.22,
    spawnFactor: 0.85,
    shardChance: 0.15,
    cometChance: 0.18,
    powerupEverySec: 18,
  },
  {
    id: "gentle-dawn",
    name: "Gentle Dawn",
    tagline: "Five hearts and a slow, kind sky. A day for streaks.",
    livesDelta: 2,
    speedFactor: 0.82,
    spawnFactor: 1.15,
    shardChance: 0.08,
    cometChance: 0.14,
    powerupEverySec: 16,
  },
  {
    id: "golden-rush",
    name: "Golden Rush",
    tagline: "Dense, quick, and rich with comets. Score big or fall trying.",
    livesDelta: 0,
    speedFactor: 1.08,
    spawnFactor: 0.88,
    shardChance: 0.16,
    cometChance: 0.24,
    powerupEverySec: 14,
  },
];

export interface DailyChallenge {
  /** Asia/Colombo date, YYYY-MM-DD. */
  date: string;
  /** Seed driving every deterministic stream for this date. */
  seed: number;
  condition: DailyCondition;
  /** Where in the power-up cycle today's sequence starts (0–3). */
  powerupCycleOffset: number;
  /** ISO instant the next challenge day begins. */
  resetsAt: string;
}

/** The full deterministic challenge for one Colombo date. */
export function dailyChallengeForDate(date: string): DailyChallenge {
  const seed = hashSeed(`starfall-daily-v1:${date}`);
  const conditionIndex =
    hashSeed(`starfall-daily-v1:${date}:condition`) % DAILY_CONDITIONS.length;
  const condition = DAILY_CONDITIONS[conditionIndex] ?? DAILY_CONDITIONS[0];
  if (!condition) throw new Error("No daily conditions defined.");
  return {
    date,
    seed,
    condition,
    powerupCycleOffset: hashSeed(`starfall-daily-v1:${date}:powerups`) % 4,
    resetsAt: challengeResetAt(date).toISOString(),
  };
}

/** Today's challenge (Asia/Colombo) at `now`. */
export function todaysDailyChallenge(now: Date): DailyChallenge {
  return dailyChallengeForDate(challengeDateFor(now));
}

// --- Precomputed fair spawn schedule --------------------------------------
//
// The daily sky is a fixed schedule derived only from the date seed:
// spawn times, kinds, normalized x positions and speed jitter are all
// decided before the run starts. Gameplay state (how many items are on
// screen, slow-mo, magnet, arena size, resizes) can never shift it, so
// every player that day faces the same sequence. The schedule itself
// enforces the shard cap: a shard that would put more than Classic's
// maxShards shards in any 4-second window (longer than a shard's fall)
// becomes a star instead — the same fairness cap standard modes apply
// live, applied here deterministically at generation time.

export type DailyItemKind =
  | "star" | "comet" | "shard" | "shield" | "heart" | "slow" | "magnet";

export interface DailySpawnEvent {
  /** Elapsed play seconds at which this item spawns. */
  atSec: number;
  kind: DailyItemKind;
  /** Normalized horizontal position, 0 (left margin) to 1 (right). */
  xNorm: number;
  /** Fall-speed jitter multiplier, 0.88–1.15. */
  speedJitter: number;
  rot: number;
  vr: number;
  phase: number;
}

const POWERUP_CYCLE: DailyItemKind[] = ["shield", "slow", "magnet", "heart"];

/** How far ahead the schedule is generated (the run-token lifetime cap). */
export const DAILY_SCHEDULE_SEC = 3600;

/**
 * The full deterministic spawn schedule for a challenge. Pure: same
 * challenge in, same schedule out, on client and server — the server
 * counts scheduled kinds to validate a submitted daily run exactly.
 */
export function dailySpawnSchedule(
  challenge: DailyChallenge,
): { regular: DailySpawnEvent[]; powerups: DailySpawnEvent[] } {
  const rules = dailyRules(challenge.condition);
  const spawnRng = dailyStreamRng(challenge.seed, "spawns-v2");
  const regular: DailySpawnEvent[] = [];
  const shardTimes: number[] = [];
  let t = 0.35;
  while (t <= DAILY_SCHEDULE_SEC) {
    const roll = spawnRng();
    const shardChance = shardChanceAt(t, rules);
    let kind: DailyItemKind =
      roll < shardChance
        ? "shard"
        : roll < shardChance + rules.cometChance
          ? "comet"
          : "star";
    if (kind === "shard") {
      const recent = shardTimes.filter((s) => t - s < 4).length;
      if (recent >= rules.maxShards) kind = "star";
      else shardTimes.push(t);
    }
    regular.push({
      atSec: t,
      kind,
      xNorm: spawnRng(),
      speedJitter: 0.88 + spawnRng() * 0.27,
      rot: spawnRng() * Math.PI,
      vr: (spawnRng() - 0.5) * 2.4,
      phase: spawnRng() * Math.PI * 2,
    });
    const level = levelForElapsedSec(t, rules);
    t += (spawnIntervalMsForLevel(level, rules) / 1000) * (0.75 + spawnRng() * 0.5);
  }

  const powerupRng = dailyStreamRng(challenge.seed, "powerups-v2");
  const powerups: DailySpawnEvent[] = [];
  let pt = rules.powerupEverySec * (0.7 + powerupRng() * 0.3);
  let cycle = challenge.powerupCycleOffset;
  while (pt <= DAILY_SCHEDULE_SEC) {
    const kind = POWERUP_CYCLE[cycle % POWERUP_CYCLE.length] ?? "slow";
    cycle += 1;
    powerups.push({
      atSec: pt,
      kind,
      xNorm: powerupRng(),
      speedJitter: 0.88 + powerupRng() * 0.27,
      rot: powerupRng() * Math.PI,
      vr: (powerupRng() - 0.5) * 2.4,
      phase: powerupRng() * Math.PI * 2,
    });
    pt += rules.powerupEverySec * (0.85 + powerupRng() * 0.3);
  }
  return { regular, powerups };
}
