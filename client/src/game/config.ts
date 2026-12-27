// ---------------------------------------------------------------------------
// Starfall — game configuration.
//
// Presentation tuning lives here (labels, palettes, entity kinds). The
// numeric difficulty rules come from the shared server/src/game-rules.ts
// module so the engine and the server's run validation always agree.
// ---------------------------------------------------------------------------

import {
  COMBO_PER_MULTIPLIER as SHARED_COMBO_PER_MULTIPLIER,
  COUNTDOWN_SEC as SHARED_COUNTDOWN_SEC,
  DIFFICULTY_RULES,
  MAX_MULTIPLIER as SHARED_MAX_MULTIPLIER,
  type DifficultyRules,
} from "../../../server/src/game-rules";

/** Top-level game states. Exactly one is active at any moment. */
export type Phase = "ready" | "countdown" | "playing" | "paused" | "over";

export type DifficultyId = "calm" | "classic" | "blitz";

/** Everything that can fall from the sky. */
export type ItemKind =
  | "star" // golden star — 10 pts, missing one costs a heart
  | "comet" // cyan comet — 25 pts, fast, missing one is free (bonus)
  | "shard" // rose shard — dodge it, touching one costs a heart
  | "shield" // power-up: blocks the next heart loss
  | "heart" // power-up: +1 heart (or bonus points when full)
  | "slow" // power-up: slows the fall for a few seconds
  | "magnet"; // power-up: pulls stars/comets toward the orb

export type PowerupKind = Extract<ItemKind, "shield" | "heart" | "slow" | "magnet">;

export interface Difficulty extends DifficultyRules {
  id: DifficultyId;
  label: string;
  tagline: string;
}

export const DIFFICULTIES: Record<DifficultyId, Difficulty> = {
  calm: {
    ...DIFFICULTY_RULES.calm,
    id: "calm",
    label: "Calm",
    tagline: "Five hearts, a gentle sky. Learn the ropes.",
  },
  classic: {
    ...DIFFICULTY_RULES.classic,
    id: "classic",
    label: "Classic",
    tagline: "Three hearts, the intended Starfall.",
  },
  blitz: {
    ...DIFFICULTY_RULES.blitz,
    id: "blitz",
    label: "Blitz",
    tagline: "Fast sky, double points, no mercy.",
  },
};

export const DIFFICULTY_LIST: Difficulty[] = [
  DIFFICULTIES.calm,
  DIFFICULTIES.classic,
  DIFFICULTIES.blitz,
];

export function isDifficultyId(value: string | null): value is DifficultyId {
  return value === "calm" || value === "classic" || value === "blitz";
}

/** Orb radius in CSS pixels. */
export const ORB_R = 26;
/** Catches in a row needed for each +1 score multiplier (caps at ×5). */
export const COMBO_PER_MULTIPLIER = SHARED_COMBO_PER_MULTIPLIER;
export const MAX_MULTIPLIER = SHARED_MAX_MULTIPLIER;
/** Brief protection after losing a heart, so a cluster can't chain-kill. */
export const INVULNERABLE_SEC = 1.25;
export const SLOW_SEC = 6;
export const MAGNET_SEC = 8;
export const MAGNET_RADIUS = 150;
export const COUNTDOWN_SEC = SHARED_COUNTDOWN_SEC; // 3 · 2 · 1 at 0.6s each

export interface Palette {
  skyTop: string;
  skyBottom: string;
  nebulaA: string;
  nebulaB: string;
  bgStar: string;
  star: string;
  comet: string;
  shard: string;
  shield: string;
  heart: string;
  slow: string;
  magnet: string;
  orbCore: string;
  orbGlow: string;
  floater: string;
  /** Outline that keeps falling items readable against the sky. */
  edge: string;
  /** Crescent moon + horizon glow tint. */
  moon: string;
}

export const NIGHT: Palette = {
  skyTop: "#131c52",
  skyBottom: "#05081a",
  nebulaA: "rgba(124,92,255,0.26)",
  nebulaB: "rgba(25,182,230,0.20)",
  bgStar: "#cdd6ff",
  star: "#ffd166",
  comet: "#6ee7ff",
  shard: "#ff7a9e",
  shield: "#7dd3fc",
  heart: "#ff8fab",
  slow: "#c4b5fd",
  magnet: "#ffb26e",
  orbCore: "#fff6dd",
  orbGlow: "rgba(255,209,102,0.55)",
  floater: "#ffe9b0",
  edge: "rgba(255,255,255,0.45)",
  moon: "rgba(255,240,200,0.9)",
};

export const DAWN: Palette = {
  skyTop: "#8ea6ee",
  skyBottom: "#e6ebff",
  nebulaA: "rgba(255,170,200,0.42)",
  nebulaB: "rgba(120,160,255,0.36)",
  bgStar: "#ffffff",
  star: "#dd9200",
  comet: "#0e7fa8",
  shard: "#d63d68",
  shield: "#0369a1",
  heart: "#d63d68",
  slow: "#6d4bd8",
  magnet: "#c2610a",
  orbCore: "#ffffff",
  orbGlow: "rgba(91,61,240,0.5)",
  floater: "#3d2696",
  edge: "rgba(23,29,77,0.35)",
  moon: "rgba(255,255,255,0.85)",
};

/** Colour-vision friendly variants: hues separated by lightness too. */
export const NIGHT_CB: Palette = {
  ...NIGHT,
  star: "#ffe14d",
  comet: "#4dc3ff",
  shard: "#ff5c39",
  shield: "#4dc3ff",
  heart: "#ff8fab",
  slow: "#b18cff",
  magnet: "#ffb26e",
};

export const DAWN_CB: Palette = {
  ...DAWN,
  star: "#b8860b",
  comet: "#005f8f",
  shard: "#c22e00",
  shield: "#005f8f",
  heart: "#c22e57",
  slow: "#5b21b6",
  magnet: "#9a4a00",
};
