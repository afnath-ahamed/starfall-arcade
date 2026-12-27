import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OneScreen } from "./OneScreen";
import { api, getPlayerName, setPlayerName, type ApiResponse } from "./api";
import {
  COUNTDOWN_SEC,
  DAWN,
  DAWN_CB,
  DIFFICULTIES,
  DIFFICULTY_LIST,
  INVULNERABLE_SEC,
  MAGNET_RADIUS,
  MAGNET_SEC,
  NIGHT,
  NIGHT_CB,
  ORB_R,
  SLOW_SEC,
  isDifficultyId,
  type Difficulty,
  type DifficultyId,
  type ItemKind,
  type Palette,
  type Phase,
  type PowerupKind,
} from "./game/config";
import {
  accuracyPercent,
  catchesToNextMultiplier,
  clamp,
  comboProgress,
  fallSpeed,
  formatTime,
  fullHeartBonus,
  gradeForRun,
  itemRadius,
  levelForElapsed,
  multiplierForCombo,
  pickSpawnKind,
  pointsFor,
  spawnIntervalMs,
  relativeSweptHit,
  type Grade,
} from "./game/logic";
import {
  checkLiveAchievements,
  evaluateOnTrack,
  satisfiedAtFinish,
  type LiveAchievement,
  type OnTrackIndicator,
  type RunSnapshot,
} from "./game/live-achievements";
import { StarfallMusic } from "./game/music";
// The daily definition is shared with the server (pure module, no
// server-only imports) so the challenge shown, the seeded sequence
// played, and the condition the server validates can never drift.
import {
  DAILY_CONDITIONS,
  dailyChallengeForDate,
  dailySpawnSchedule,
  type DailyChallenge,
  type DailySpawnEvent,
} from "../server/daily";

// ---------------------------------------------------------------------------
// Starfall — a complete little arcade game.
//
// Catch golden stars (10 pts) and cyan comets (25 pts, bonus-only: missing
// one is free), dodge rose shards, and grab power-ups (shield, heart,
// slow-mo, magnet). Every 8 catches in a row raises the score multiplier
// up to ×5. Missing a star or touching a shard costs a heart; a short
// invulnerability window after each loss stops clusters chain-killing you.
//
// Structure: tuning lives in game/config.ts, pure rules in game/logic.ts,
// this file is the engine (canvas loop, input, sound) plus the React shell
// (HUD, panels). Scores persist through the server actions in
// server/src/actions.ts, broken down by difficulty. Achievements are
// defined and evaluated server-side (server/src/achievements.ts) from the
// saved run history; this file only renders the catalog, progress, and
// unlock notifications the server returns. Every run is authorized by
// a server-issued single-use session (startRun) and validated
// mathematically on save; daily runs play a precomputed seeded spawn
// schedule (Asia/Colombo boundary, shared definition in
// server/src/daily.ts) so everyone gets the same sky that day, with
// the first started attempt ranking. Music is a separate generative
// track (game/music.ts) with its own toggle/volume, distinct from SFX.
// ---------------------------------------------------------------------------

interface Falling {
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  r: number;
  kind: ItemKind;
  rot: number;
  vr: number;
  phase: number;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  color: string;
  r: number;
}

interface Floater {
  x: number;
  y: number;
  text: string;
  color: string;
  life: number;
}

interface BgStar {
  x: number;
  y: number;
  r: number;
  phase: number;
  speed: number;
}

interface Hud {
  score: number;
  combo: number;
  lives: number;
  startLives: number;
  maxLives: number;
  level: number;
  elapsed: number;
  shield: boolean;
  slowSec: number;
  magnetSec: number;
}

interface LastRun {
  runId: number;
  score: number;
  caught: number;
  comets: number;
  missed: number;
  shardsHit: number;
  powerups: number;
  bestCombo: number;
  level: number;
  seconds: number;
  accuracy: number;
  grade: Grade;
  difficulty: DifficultyId;
  mode: "standard" | "daily";
  /** True when the player started a daily run (credited or not). */
  attemptedDaily: boolean;
  challengeDate: string | null;
  conditionName: string | null;
  dailyCredited: boolean | null;
  isDailyBest: boolean;
  dailyBest: number | null;
  leaderboardRank: number | null;
  dailyRank: number | null;
  isNewBest: boolean | null;
  isFirstRun: boolean;
  rankedDaily: boolean;
  attemptNumber: number;
  /** Achievements this run unlocked; null until the save responds. */
  newAchievements: UnlockedSummary[] | null;
  /**
   * Ids already toasted mid-run. The game-over panel lists them as
   * unlocked during the run instead of celebrating them a second time.
   */
  toastedMidRun: string[];
}

/** One queued mid-run notification (unlock toast or "close" hint). */
interface AchievementToast {
  key: number;
  kind: "unlock" | "hint";
  achievement: LiveAchievement;
  /** Projected progress for hints, e.g. "18 / 20". */
  progress?: string;
}

type Achievement = ApiResponse<typeof api, "getAchievements">["achievements"][number];
type UnlockedSummary = ApiResponse<typeof api, "recordScore">["newAchievements"][number];

type Overlay = "scores" | "achievements" | "help" | null;
type ScoresFilter = DifficultyId | "all" | "daily";
type ScoresTab = "runs" | "leaderboard" | "daily";
type RunMode = "standard" | "daily";

/** What kind of run is in progress (or was last played). */
interface RunConfig {
  mode: RunMode;
  challenge: DailyChallenge | null;
}

/** A finished run's save payload, kept for retry with the same key. */
interface PendingSave {
  payload: RecordPayload;
  savedAt: number;
}

type RecordPayload = {
  runToken: string;
  idempotencyKey: string;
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
  heartsLost: number;
  shieldBlocks: number;
  invulnerableBlocks: number;
  heartsGained: number;
  fullHeartBonuses: number;
  mode: RunMode;
  challengeDate: string | null;
  conditionId: string | null;
  unlockEvents: { achievementId: string; elapsedMs: number; crossedAt: string }[];
};

const PENDING_SAVE_KEY = "starfall-pending-save";

function loadPendingSave(): PendingSave | null {
  try {
    const raw = localStorage.getItem(PENDING_SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingSave;
    if (!parsed.payload?.runToken || !parsed.payload?.idempotencyKey) return null;
    // Sessions expire within the hour; older saves can never land.
    if (Date.now() - parsed.savedAt > 55 * 60 * 1000) {
      localStorage.removeItem(PENDING_SAVE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Classic difficulty with the day's condition layered over it. */
function dailyDifficulty(challenge: DailyChallenge): Difficulty {
  const base = DIFFICULTIES.classic;
  const c = challenge.condition;
  return {
    ...base,
    label: "Daily",
    tagline: c.tagline,
    lives: base.lives + c.livesDelta,
    maxLives: base.maxLives + c.livesDelta,
    baseSpeed: base.baseSpeed * c.speedFactor,
    spawnMs: base.spawnMs * c.spawnFactor,
    spawnFloorMs: base.spawnFloorMs * c.spawnFactor,
    shardChance: c.shardChance,
    cometChance: c.cometChance,
    powerupEverySec: c.powerupEverySec,
    scoreMultiplier: 1,
  };
}

function loadMusicVolume(): number {
  try {
    const saved = Number(localStorage.getItem("starfall-music-volume"));
    if (Number.isFinite(saved) && saved >= 0 && saved <= 1) return saved;
  } catch {
    /* storage unavailable */
  }
  return 0.7;
}

const POWERUP_CYCLE: PowerupKind[] = ["shield", "slow", "magnet", "heart"];

function loadDifficulty(): DifficultyId {
  try {
    const saved = localStorage.getItem("starfall-difficulty");
    if (isDifficultyId(saved)) return saved;
  } catch {
    /* storage unavailable */
  }
  return "classic";
}

function starPath(ctx: CanvasRenderingContext2D, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? r : r * 0.45;
    const a = (Math.PI / 5) * i - Math.PI / 2;
    const px = Math.cos(a) * rad;
    const py = Math.sin(a) * rad;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function heartPath(ctx: CanvasRenderingContext2D, r: number) {
  ctx.beginPath();
  ctx.moveTo(0, r * 0.85);
  ctx.bezierCurveTo(-r * 1.25, r * 0.1, -r * 0.72, -r * 0.95, 0, -r * 0.38);
  ctx.bezierCurveTo(r * 0.72, -r * 0.95, r * 1.25, r * 0.1, 0, r * 0.85);
  ctx.closePath();
}

function shieldPath(ctx: CanvasRenderingContext2D, r: number) {
  ctx.beginPath();
  ctx.moveTo(0, -r);
  ctx.lineTo(r * 0.82, -r * 0.62);
  ctx.lineTo(r * 0.82, r * 0.12);
  ctx.quadraticCurveTo(r * 0.82, r * 0.78, 0, r);
  ctx.quadraticCurveTo(-r * 0.82, r * 0.78, -r * 0.82, r * 0.12);
  ctx.lineTo(-r * 0.82, -r * 0.62);
  ctx.closePath();
}

/** Draws a power-up glyph centred on the origin. */
function drawPowerup(
  ctx: CanvasRenderingContext2D,
  kind: PowerupKind,
  r: number,
  color: string,
) {
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 14;
  // Soft halo ring so power-ups read as "special" at a glance.
  ctx.globalAlpha = 0.35;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, 0, r + 6, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
  if (kind === "shield") {
    shieldPath(ctx, r);
    ctx.fill();
  } else if (kind === "heart") {
    heartPath(ctx, r);
    ctx.fill();
  } else if (kind === "slow") {
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.92, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -r * 0.62);
    ctx.moveTo(0, 0);
    ctx.lineTo(r * 0.45, r * 0.2);
    ctx.stroke();
  } else {
    // Magnet: a horseshoe — thick arc with two tips.
    ctx.lineWidth = r * 0.52;
    ctx.beginPath();
    ctx.arc(0, -r * 0.1, r * 0.62, Math.PI, 0, false);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-r * 0.62, -r * 0.1);
    ctx.lineTo(-r * 0.62, r * 0.72);
    ctx.moveTo(r * 0.62, -r * 0.1);
    ctx.lineTo(r * 0.62, r * 0.72);
    ctx.stroke();
  }
  ctx.shadowBlur = 0;
}

export function App() {
  const queryClient = useQueryClient();
  const scoresFilterRef = useRef<ScoresFilter>("all");
  const recentLimitRef = useRef(15);
  const scores = useQuery({
    queryKey: ["scores"],
    queryFn: () =>
      api.getScores({
        filter: scoresFilterRef.current,
        limit: recentLimitRef.current,
        offset: 0,
      }),
  });
  // Fetched on load so the footer/menu counts are live and any retroactive
  // unlocks from older runs sync silently before the next game ends.
  const achievements = useQuery({
    queryKey: ["achievements"],
    queryFn: () => api.getAchievements({}),
  });
  // Today's challenge for the menu card; refetched at daily start so a
  // panel left open across midnight never starts yesterday's seed.
  const daily = useQuery({
    queryKey: ["daily"],
    queryFn: () => api.getDailyChallenge({}),
  });

  const [phase, setPhase] = useState<Phase>("ready");
  const [difficultyId, setDifficultyId] = useState<DifficultyId>(loadDifficulty);
  const [hud, setHud] = useState<Hud>(() => {
    const d = DIFFICULTIES[loadDifficulty()];
    return {
      score: 0,
      combo: 0,
      lives: d.lives,
      startLives: d.lives,
      maxLives: d.maxLives,
      level: 1,
      elapsed: 0,
      shield: false,
      slowSec: 0,
      magnetSec: 0,
    };
  });
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [scoresTab, setScoresTab] = useState<ScoresTab>("runs");
  const [scoresFilter, setScoresFilter] = useState<ScoresFilter>("all");
  const [recentLimit, setRecentLimit] = useState(15);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [confirmAbandon, setConfirmAbandon] = useState<"restart" | "menu" | null>(null);
  const [pendingSave, setPendingSave] = useState<PendingSave | null>(loadPendingSave);
  const [colorblind, setColorblind] = useState(
    () =>
      typeof localStorage !== "undefined" &&
      localStorage.getItem("starfall-colorblind") === "on",
  );
  const [runMode, setRunMode] = useState<RunMode>("standard");
  const [dailyConditionName, setDailyConditionName] = useState("");
  /** Provisional end-of-run achievement pace indicators. */
  const [onTrack, setOnTrack] = useState<OnTrackIndicator[]>([]);
  const [musicOn, setMusicOn] = useState(
    () =>
      typeof localStorage !== "undefined" &&
      localStorage.getItem("starfall-music") === "on",
  );
  const [musicVolume, setMusicVolumeState] = useState(loadMusicVolume);
  const [verifyResult, setVerifyResult] = useState("");
  const [playerName, setPlayerNameState] = useState(getPlayerName);
  const [nameStatus, setNameStatus] = useState("");
  const [soundOn, setSoundOn] = useState(
    () => typeof localStorage === "undefined" || localStorage.getItem("starfall-sound") !== "off",
  );
  const [lastRun, setLastRun] = useState<LastRun | null>(null);
  const lastRunRef = useRef<LastRun | null>(null);
  lastRunRef.current = lastRun;
  const [saveError, setSaveError] = useState("");
  const [banner, setBanner] = useState<{ id: number; text: string; sub?: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [countdownValue, setCountdownValue] = useState(3);
  /** Mid-run achievement toasts, shown one at a time (head first). */
  const [toastQueue, setToastQueue] = useState<AchievementToast[]>([]);
  const leaderboard = useQuery({
    queryKey: ["leaderboard"],
    queryFn: () => api.getLeaderboard({}),
    enabled: overlay === "scores",
  });

  // --- refs the frame loop reads (never stale, never re-render) ---
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef<Phase>("ready");
  const difficultyRef = useRef<Difficulty>(DIFFICULTIES[difficultyId]);
  const selectedDifficultyRef = useRef<DifficultyId>(difficultyId);
  const runConfigRef = useRef<RunConfig>({ mode: "standard", challenge: null });
  const musicRef = useRef<StarfallMusic | null>(null);
  const musicOnRef = useRef(musicOn);
  const musicVolumeRef = useRef(musicVolume);
  /** Exact in-run crossings captured this run, by achievement id. */
  const crossingEventsRef = useRef(
    new Map<string, { achievementId: string; elapsedMs: number; crossedAt: string }>(),
  );
  const onTrackIdsRef = useRef(new Set<string>());
  const soundRef = useRef(soundOn);
  const paletteRef = useRef<Palette>(NIGHT);
  const activePointerRef = useRef<number | null>(null);
  const bannerTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submittedRunIdRef = useRef(0);
  /** Server-issued session for the current run. */
  const startingRef = useRef(false);
  const sessionRef = useRef<{
    runToken: string;
    idempotencyKey: string;
    attemptNumber: number;
    ranked: boolean;
  } | null>(null);
  const pausedFromRef = useRef<Phase>("playing");
  const overlayRef = useRef<Overlay>(null);
  overlayRef.current = overlay;
  const colorblindRef = useRef(colorblind);
  colorblindRef.current = colorblind;
  const paletteApplyRef = useRef<() => void>(() => {});
  const audioRef = useRef<AudioContext | null>(null);
  // --- live achievement toasts (see game/live-achievements.ts) ---
  // Locked catalog snapshot for the current run; baseline `current`
  // values are prior history only, so prior + this run is exact.
  const lockedSnapshotRef = useRef<{ runId: number; locked: LiveAchievement[] }>({
    runId: -1,
    locked: [],
  });
  const toastedIdsRef = useRef(new Set<string>());
  const hintedIdsRef = useRef(new Set<string>());
  const toastKeyRef = useRef(0);
  const achievementsDataRef = useRef(achievements.data);
  achievementsDataRef.current = achievements.data;
  const reducedMotion = useRef(
    typeof matchMedia !== "undefined" &&
      matchMedia("(prefers-reduced-motion: reduce)").matches,
  );

  const world = useRef({
    w: 360,
    h: 520,
    orb: { x: 180, y: 440, tx: 180, ty: 440 },
    trail: [] as { x: number; y: number }[],
    items: [] as Falling[],
    particles: [] as Particle[],
    floaters: [] as Floater[],
    bg: [] as BgStar[],
    keys: new Set<string>(),
    runId: 0,
    score: 0,
    combo: 0,
    bestCombo: 0,
    caught: 0,
    comets: 0,
    missed: 0,
    shardsHit: 0,
    powerups: 0,
    heartsLost: 0,
    shieldBlocks: 0,
    invulnerableBlocks: 0,
    heartsGained: 0,
    fullHeartBonuses: 0,
    lives: DIFFICULTIES.classic.lives,
    elapsed: 0,
    level: 1,
    spawnIn: 0,
    powerupIn: 14,
    powerupCycle: 0,
    shield: false,
    slowT: 0,
    magnetT: 0,
    invulnT: 0,
    countdown: 0,
    lastCountInt: 0,
    shake: 0,
    flash: 0,
    hudIn: 0,
    ambientIn: 0,
    submitted: false,
    orbPrev: { x: 180, y: 440 },
    // Daily mode only: the precomputed seeded spawn schedule and how
    // far through it the run has consumed. Null in standard modes.
    dailySchedule: null as {
      regular: DailySpawnEvent[];
      powerups: DailySpawnEvent[];
      regularIdx: number;
      powerupIdx: number;
    } | null,
  });

  const record = useMutation({
    mutationFn: (args: RecordPayload) => api.recordScore(args),
    onSuccess: (res, args) => {
      // Saved (or idempotently replayed): clear the pending recovery.
      try {
        const pending = loadPendingSave();
        if (pending?.payload.idempotencyKey === args.idempotencyKey) {
          localStorage.removeItem(PENDING_SAVE_KEY);
        }
      } catch {
        /* storage unavailable */
      }
      setPendingSave((prev) =>
        prev?.payload.idempotencyKey === args.idempotencyKey ? null : prev,
      );
      setSaveError("");
      // Ignore a late response for the panel if another run started;
      // the queries below still refresh to the authoritative state.
      const isCurrentRun = submittedRunIdRef.current;
      setLastRun((prev) =>
        prev && prev.runId === isCurrentRun
          ? {
              ...prev,
              isNewBest: res.isNewBest,
              isFirstRun: res.isFirstRunInDifficulty,
              mode: res.mode,
              dailyCredited: res.dailyCredited,
              isDailyBest: res.isDailyBest,
              dailyBest: res.dailyBest,
              leaderboardRank: res.leaderboardRank,
              dailyRank: res.dailyRank,
              rankedDaily: res.rankedDaily,
              attemptNumber: res.attemptNumber,
              newAchievements: res.newAchievements,
            }
          : prev,
      );
      const fresh = res.newAchievements.filter(
        (a) => !toastedIdsRef.current.has(a.id),
      );
      if (fresh.length > 0 && lastRunRef.current?.runId === isCurrentRun) {
        celebrateUnlocksRef.current(fresh.map((a) => a.name));
      }
      void queryClient.invalidateQueries({ queryKey: ["scores"] });
      void queryClient.invalidateQueries({ queryKey: ["achievements"] });
      void queryClient.invalidateQueries({ queryKey: ["daily"] });
      void queryClient.invalidateQueries({ queryKey: ["leaderboard"] });
    },
    onError: (e) =>
      setSaveError(
        `That run couldn't be saved yet: ${e.message} Use “Retry save” — retrying is safe and can't double-count.`,
      ),
  });
  const recordRef = useRef(record.mutate);
  recordRef.current = record.mutate;
  // Assigned below, once `tone`/`announce` exist; the mutation callback
  // above calls through this ref so it never captures a stale closure.
  const celebrateUnlocksRef = useRef<(names: string[]) => void>(() => {});

  const verifyStats = useMutation({
    mutationFn: () => api.verifyPlayerStats({ repair: true }),
    onSuccess: (res) => {
      setVerifyResult(
        res.matches
          ? `Verified: materialized stats match all ${res.gamesChecked} saved runs.`
          : `Repaired ${res.differences.length} drifted field${
              res.differences.length === 1 ? "" : "s"
            } (${res.differences.map((d) => d.field).join(", ")}); stats now match all ${res.gamesChecked} saved runs.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["scores"] });
      void queryClient.invalidateQueries({ queryKey: ["achievements"] });
    },
    onError: (e) => setVerifyResult(`Couldn't verify stats: ${e.message}`),
  });

  const setPhaseBoth = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const announce = useCallback((text: string) => setAnnouncement(text), []);

  const showBanner = useCallback((text: string, sub?: string) => {
    if (bannerTimeoutRef.current) clearTimeout(bannerTimeoutRef.current);
    setBanner({ id: Date.now(), text, sub });
    bannerTimeoutRef.current = setTimeout(() => setBanner(null), 1700);
  }, []);

  const syncHud = useCallback(() => {
    const g = world.current;
    setHud({
      score: g.score,
      combo: g.combo,
      lives: Math.max(0, g.lives),
      startLives: difficultyRef.current.lives,
      maxLives: difficultyRef.current.maxLives,
      level: g.level,
      elapsed: g.elapsed,
      shield: g.shield,
      slowSec: Math.ceil(g.slowT),
      magnetSec: Math.ceil(g.magnetT),
    });
  }, []);

  /** One synthesized tone. `delaySec` schedules arpeggios without timers. */
  const tone = useCallback(
    (freq: number, dur = 0.12, type: OscillatorType = "sine", gain = 0.08, delaySec = 0) => {
      if (!soundRef.current) return;
      try {
        audioRef.current ??= new AudioContext();
        const ac = audioRef.current;
        if (ac.state === "suspended") void ac.resume();
        const start = ac.currentTime + delaySec;
        const osc = ac.createOscillator();
        const g = ac.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, start);
        g.gain.setValueAtTime(gain, start);
        g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(g).connect(ac.destination);
        osc.start(start);
        osc.stop(start + dur);
      } catch {
        // No audio available; the game plays silently.
      }
    },
    [],
  );

  const ensureMusic = useCallback(() => {
    musicRef.current ??= new StarfallMusic(musicVolumeRef.current);
    return musicRef.current;
  }, []);

  celebrateUnlocksRef.current = (names) => {
    announce(
      names.length === 1
        ? `Achievement unlocked: ${names[0]}.`
        : `${names.length} achievements unlocked: ${names.join(", ")}.`,
    );
    // Little rising arpeggio, distinct from the game-over sting.
    tone(784, 0.12, "triangle", 0.08, 0.55);
    tone(988, 0.12, "triangle", 0.08, 0.67);
    tone(1319, 0.22, "triangle", 0.08, 0.79);
  };

  /**
   * Mid-run achievement check: toasts thresholds the current run has
   * irreversibly crossed (see live-achievements.ts for which metrics
   * qualify and which wait for game over), plus one subtle "close"
   * hint per achievement per run. Called after catches, on level-up,
   * and on the HUD tick (for survival-time thresholds). No-ops outside
   * a run or before the catalog snapshot exists.
   */
  const checkLiveAchievementsNow = useCallback(() => {
    if (phaseRef.current !== "playing") return;
    const g = world.current;
    const snapshot = lockedSnapshotRef.current;
    if (snapshot.runId !== g.runId || snapshot.locked.length === 0) return;
    const runSnapshot: RunSnapshot = {
      score: g.score,
      bestCombo: g.bestCombo,
      caught: g.caught,
      comets: g.comets,
      powerups: g.powerups,
      elapsedSec: g.elapsed,
      level: g.level,
      difficulty: difficultyRef.current.id,
      missed: g.missed,
      shardsHit: g.shardsHit,
    };
    const { crossed, hints } = checkLiveAchievements(
      snapshot.locked,
      runSnapshot,
      toastedIdsRef.current,
      hintedIdsRef.current,
    );

    // On-track indicators for end-of-run achievements: provisional
    // pace only, cleared immediately when a miss/shard voids them.
    const indicators = evaluateOnTrack(snapshot.locked, runSnapshot);
    const indicatorIds = new Set(indicators.map((i) => i.achievement.id));
    const newlyOnTrack = indicators.filter(
      (i) => !onTrackIdsRef.current.has(i.achievement.id),
    );
    const lostOnTrack = [...onTrackIdsRef.current].filter(
      (id) => !indicatorIds.has(id),
    );
    onTrackIdsRef.current = indicatorIds;
    setOnTrack((prev) => {
      const signature = (list: OnTrackIndicator[]) =>
        list.map((i) => `${i.achievement.id}:${i.detail}`).join("|");
      return signature(prev) === signature(indicators) ? prev : indicators;
    });

    if (crossed.length === 0 && hints.length === 0) {
      if (newlyOnTrack.length > 0) {
        const first = newlyOnTrack[0];
        if (first) {
          announce(
            `On track for ${first.achievement.name}: ${first.detail}. Provisional until the run ends.`,
          );
        }
      } else if (lostOnTrack.length > 0) {
        const lost = snapshot.locked.find((a) => a.id === lostOnTrack[0]);
        if (lost) announce(`${lost.name} is no longer on track.`);
      }
      return;
    }
    for (const a of crossed) {
      toastedIdsRef.current.add(a.id);
      // Capture the exact crossing moment for the server to store.
      if (!crossingEventsRef.current.has(a.id)) {
        crossingEventsRef.current.set(a.id, {
          achievementId: a.id,
          elapsedMs: Math.round(g.elapsed * 1000),
          crossedAt: new Date().toISOString(),
        });
      }
    }
    for (const h of hints) hintedIdsRef.current.add(h.achievement.id);

    const formatValue = (a: LiveAchievement, value: number) =>
      a.format === "time"
        ? `${formatTime(value)} / ${formatTime(a.target)}`
        : `${value.toLocaleString()} / ${a.target.toLocaleString()}`;
    const unlockToasts: AchievementToast[] = crossed.map((achievement) => ({
      key: ++toastKeyRef.current,
      kind: "unlock",
      achievement,
    }));
    const hintToasts: AchievementToast[] = hints.map(({ achievement, value }) => ({
      key: ++toastKeyRef.current,
      kind: "hint",
      achievement,
      progress: formatValue(achievement, value),
    }));
    setToastQueue((prev) => {
      // Unlocks jump ahead of queued hints but never interrupt the
      // toast currently on screen; hints are dropped if the queue is
      // already long, so notifications can't pile up over gameplay.
      const [head, ...rest] = prev;
      const queued = head
        ? [head, ...unlockToasts, ...rest]
        : [...unlockToasts, ...rest];
      return queued.length >= 4 ? queued : [...queued, ...hintToasts];
    });

    if (crossed.length > 0) {
      announce(
        crossed.length === 1
          ? `Achievement unlocked: ${crossed[0]?.name}. Banked when this run ends.`
          : `${crossed.length} achievements unlocked: ${crossed
              .map((a) => a.name)
              .join(", ")}. Banked when this run ends.`,
      );
      tone(784, 0.12, "triangle", 0.07);
      tone(988, 0.12, "triangle", 0.07, 0.11);
      tone(1319, 0.2, "triangle", 0.07, 0.22);
    } else if (hints.length > 0) {
      const first = hints[0];
      if (first) {
        announce(
          `Close to unlocking ${first.achievement.name}: ${formatValue(
            first.achievement,
            first.value,
          )}.`,
        );
      }
    }
  }, [announce, tone]);
  const checkLiveRef = useRef(checkLiveAchievementsNow);
  checkLiveRef.current = checkLiveAchievementsNow;

  /** Snapshot the locked catalog as this run's live-toast baseline. */
  const snapshotLocked = useCallback((runId: number) => {
    const data = achievementsDataRef.current;
    if (!data) return;
    lockedSnapshotRef.current = {
      runId,
      locked: data.achievements.filter((a) => !a.unlocked),
    };
  }, []);

  // Baseline safety: the locked-catalog snapshot is taken once, from
  // a fresh fetch at run start (see startGame). It is never adopted
  // or refreshed mid-run — another tab saving a run must not shift
  // this run's baseline, re-toast unlocks, or move crossing moments.
  // The server dedupes unlocks regardless.

  // Advance the toast queue one at a time. Pausing holds the current
  // toast (and the queue) instead of letting it expire unseen; the
  // game-over panel supersedes toasts, so they clear when a run ends.
  const currentToast = toastQueue[0];
  useEffect(() => {
    if (!currentToast) return;
    if (phase === "over" || phase === "ready") {
      setToastQueue([]);
      return;
    }
    if (phase !== "playing" && phase !== "countdown") return;
    const timer = setTimeout(
      () => setToastQueue((prev) => prev.slice(1)),
      currentToast.kind === "unlock" ? 3600 : 2400,
    );
    return () => clearTimeout(timer);
  }, [currentToast, phase]);

  const startGame = useCallback(
    async (options?: { mode?: RunMode }) => {
      if (startingRef.current) return;
      startingRef.current = true;
      setStarting(true);
      setStartError("");
      const mode = options?.mode ?? "standard";
      try {
        // Server-issued single-use session first: it binds the run
        // to this player/mode/day and counts a daily attempt now.
        // No session, no savable run — fail before the countdown.
        const session = await api.startRun({
          mode,
          difficulty: selectedDifficultyRef.current,
        });
        // Fresh achievement baseline so another tab's save can't
        // make this run's toasts stale.
        try {
          await achievements.refetch();
        } catch {
          /* cached baseline is still safe; server dedupes */
        }
        // The session is authoritative for the date; the condition
        // and seed are derived deterministically from that date.
        const challenge: DailyChallenge | null =
          mode === "daily" && session.challengeDate
            ? dailyChallengeForDate(session.challengeDate)
            : null;
        sessionRef.current = {
          runToken: session.runToken,
          idempotencyKey:
            typeof crypto !== "undefined" && "randomUUID" in crypto
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          attemptNumber: session.attemptNumber,
          ranked: session.ranked,
        };
        const g = world.current;
        const diff = challenge
          ? dailyDifficulty(challenge)
          : DIFFICULTIES[session.difficulty];
        runConfigRef.current = { mode, challenge };
        difficultyRef.current = diff;
        setRunMode(mode);
        setDailyConditionName(challenge?.condition.name ?? "");
        g.runId += 1;
        g.items = [];
        g.particles = [];
        g.floaters = [];
        g.trail = [];
        g.score = 0;
        g.combo = 0;
        g.bestCombo = 0;
        g.caught = 0;
        g.comets = 0;
        g.missed = 0;
        g.shardsHit = 0;
        g.powerups = 0;
        g.heartsLost = 0;
        g.shieldBlocks = 0;
        g.invulnerableBlocks = 0;
        g.heartsGained = 0;
        g.fullHeartBonuses = 0;
        g.lives = diff.lives;
        g.elapsed = 0;
        g.level = 1;
        g.spawnIn = 350;
        // Daily: precomputed seeded schedule — identical sky for
        // everyone, immune to occupancy/slow-mo/arena-size drift.
        g.dailySchedule = challenge
          ? { ...dailySpawnSchedule(challenge), regularIdx: 0, powerupIdx: 0 }
          : null;
        g.powerupCycle = challenge
          ? challenge.powerupCycleOffset
          : Math.floor(Math.random() * POWERUP_CYCLE.length);
        g.powerupIn = 14;
        g.shield = false;
        g.slowT = 0;
        g.magnetT = 0;
        g.invulnT = 0;
        g.shake = 0;
        g.flash = 0;
        g.submitted = false;
        g.countdown = COUNTDOWN_SEC;
        g.lastCountInt = 0;
        g.orb.x = g.w / 2;
        g.orb.y = g.h - 90;
        g.orb.tx = g.orb.x;
        g.orb.ty = g.orb.y;
        g.orbPrev = { x: g.orb.x, y: g.orb.y };
        setLastRun(null);
        setSaveError("");
        setOverlay(null);
        setConfirmAbandon(null);
        setBanner(null);
        setCountdownValue(3);
        setOnTrack([]);
        onTrackIdsRef.current = new Set();
        crossingEventsRef.current = new Map();
        toastedIdsRef.current = new Set();
        hintedIdsRef.current = new Set();
        setToastQueue([]);
        snapshotLocked(g.runId);
        syncHud();
        setPhaseBoth("countdown");
        if (musicOnRef.current) {
          const music = ensureMusic();
          music.setLevel(0.45);
          music.start();
        }
        announce(
          challenge
            ? `Daily challenge: ${challenge.condition.name}. ${challenge.condition.tagline} ${
                session.ranked
                  ? "This is your ranked attempt today."
                  : `Attempt ${session.attemptNumber} — practice; your first attempt ranks.`
              } Get ready.`
            : `${diff.label} mode. Get ready.`,
        );
        void queryClient.invalidateQueries({ queryKey: ["daily"] });
      } catch (e) {
        const message =
          e instanceof Error ? e.message : "Couldn't start a run session.";
        setStartError(`Couldn't start: ${message}`);
        announce(`Couldn't start the run. ${message}`);
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
    },
    [achievements, announce, ensureMusic, queryClient, setPhaseBoth, snapshotLocked, syncHud],
  );

  const startDaily = useCallback(() => startGame({ mode: "daily" }), [startGame]);

  /** Restarts the current/last mode (paused Restart, daily retry). */
  const restartCurrentMode = useCallback(() => {
    if (runConfigRef.current.mode === "daily") void startDaily();
    else void startGame();
  }, [startDaily, startGame]);

  const goToMenu = useCallback(() => {
    const g = world.current;
    g.items = [];
    g.particles = [];
    g.floaters = [];
    g.score = 0;
    g.combo = 0;
    g.lives = difficultyRef.current.lives;
    g.elapsed = 0;
    g.level = 1;
    g.shield = false;
    g.slowT = 0;
    g.magnetT = 0;
    g.invulnT = 0;
    setOverlay(null);
    setConfirmAbandon(null);
    setBanner(null);
    setToastQueue([]);
    setOnTrack([]);
    onTrackIdsRef.current = new Set();
    runConfigRef.current = { mode: "standard", challenge: null };
    difficultyRef.current = DIFFICULTIES[selectedDifficultyRef.current];
    setRunMode("standard");
    setDailyConditionName("");
    g.dailySchedule = null;
    sessionRef.current = null;
    syncHud();
    setPhaseBoth("ready");
  }, [setPhaseBoth, syncHud]);

  const pauseGame = useCallback(() => {
    if (phaseRef.current === "playing" || phaseRef.current === "countdown") {
      pausedFromRef.current = phaseRef.current;
      setPhaseBoth("paused");
      announce("Paused.");
    }
  }, [announce, setPhaseBoth]);

  const resumeGame = useCallback(() => {
    if (phaseRef.current === "paused") {
      setOverlay(null);
      setConfirmAbandon(null);
      setPhaseBoth(pausedFromRef.current === "countdown" ? "countdown" : "playing");
      announce("Resumed.");
    }
  }, [announce, setPhaseBoth]);

  /**
   * Opening a panel mid-run pauses first — including during the
   * countdown, so play can never start behind an overlay.
   */
  const openOverlay = useCallback(
    (kind: Exclude<Overlay, null>, tab?: ScoresTab) => {
      if (phaseRef.current === "playing" || phaseRef.current === "countdown") {
        pausedFromRef.current = phaseRef.current;
        setPhaseBoth("paused");
      }
      if (tab) setScoresTab(tab);
      setOverlay(kind);
    },
    [setPhaseBoth],
  );

  const selectDifficulty = useCallback(
    (id: DifficultyId) => {
      selectedDifficultyRef.current = id;
      if (runConfigRef.current.mode === "standard") {
        difficultyRef.current = DIFFICULTIES[id];
      }
      setDifficultyId(id);
      try {
        localStorage.setItem("starfall-difficulty", id);
      } catch {
        /* storage unavailable */
      }
      if (phaseRef.current === "ready") {
        world.current.lives = DIFFICULTIES[id].lives;
        syncHud();
      }
    },
    [syncHud],
  );

  const toggleSound = useCallback(() => {
    const next = !soundRef.current;
    soundRef.current = next;
    setSoundOn(next);
    try {
      localStorage.setItem("starfall-sound", next ? "on" : "off");
    } catch {
      /* storage unavailable */
    }
    if (next) tone(880, 0.08);
  }, [tone]);

  // --- generative music (separate from SFX; see game/music.ts) ---
  const toggleMusic = useCallback(() => {
    const next = !musicOnRef.current;
    musicOnRef.current = next;
    setMusicOn(next);
    try {
      localStorage.setItem("starfall-music", next ? "on" : "off");
    } catch {
      /* storage unavailable */
    }
    if (next) {
      // This click/keypress is the user gesture autoplay policy needs.
      const music = ensureMusic();
      music.setLevel(phaseRef.current === "playing" ? 1 : 0.45);
      music.start();
      announce("Music on.");
    } else {
      musicRef.current?.stop();
      announce("Music off.");
    }
  }, [announce, ensureMusic]);

  const setMusicVolume = useCallback(
    (volume: number) => {
      musicVolumeRef.current = volume;
      setMusicVolumeState(volume);
      try {
        localStorage.setItem("starfall-music-volume", String(volume));
      } catch {
        /* storage unavailable */
      }
      musicRef.current?.setVolume(volume);
    },
    [],
  );

  // Duck the track under menus/pause; full level only in play. Music
  // never starts here — only from a gesture (toggle or Play).
  useEffect(() => {
    musicRef.current?.setLevel(
      phase === "playing" && !overlay ? 1 : phase === "over" ? 0.6 : 0.45,
    );
  }, [phase, overlay]);

  useEffect(() => () => musicRef.current?.stop(), []);

  const endGame = useCallback(() => {
    const g = world.current;
    if (g.submitted) return;
    g.submitted = true;
    submittedRunIdRef.current = g.runId;
    setPhaseBoth("over");
    tone(392, 0.18, "triangle");
    tone(311, 0.18, "triangle", 0.08, 0.16);
    tone(262, 0.32, "triangle", 0.08, 0.32);
    const diff = difficultyRef.current;
    const accuracy = accuracyPercent(g.caught, g.missed, g.comets);
    const config = runConfigRef.current;
    // End-of-run achievements become true exactly now: capture the
    // finish moment as their crossing (server validates and only
    // honours events for achievements that genuinely unlock).
    const snapshot = lockedSnapshotRef.current;
    if (snapshot.runId === g.runId) {
      const finishSnapshot: RunSnapshot = {
        score: g.score,
        bestCombo: g.bestCombo,
        caught: g.caught,
        comets: g.comets,
        powerups: g.powerups,
        elapsedSec: g.elapsed,
        level: g.level,
        difficulty: diff.id,
        missed: g.missed,
        shardsHit: g.shardsHit,
      };
      for (const a of satisfiedAtFinish(snapshot.locked, finishSnapshot)) {
        if (!crossingEventsRef.current.has(a.id)) {
          crossingEventsRef.current.set(a.id, {
            achievementId: a.id,
            elapsedMs: Math.round(g.elapsed * 1000),
            crossedAt: new Date().toISOString(),
          });
        }
      }
    }
    setOnTrack([]);
    onTrackIdsRef.current = new Set();
    const run: LastRun = {
      runId: g.runId,
      score: g.score,
      caught: g.caught,
      comets: g.comets,
      missed: g.missed,
      shardsHit: g.shardsHit,
      powerups: g.powerups,
      bestCombo: g.bestCombo,
      level: g.level,
      seconds: Math.round(g.elapsed),
      accuracy,
      grade: gradeForRun(g.score, accuracy, g.bestCombo, diff),
      difficulty: diff.id,
      mode: config.mode,
      attemptedDaily: config.mode === "daily",
      challengeDate: config.challenge?.date ?? null,
      conditionName: config.challenge?.condition.name ?? null,
      dailyCredited: null,
      isDailyBest: false,
      dailyBest: null,
      leaderboardRank: null,
      dailyRank: null,
      isNewBest: null,
      isFirstRun: false,
      rankedDaily: sessionRef.current?.ranked ?? false,
      attemptNumber: sessionRef.current?.attemptNumber ?? 1,
      newAchievements: null,
      toastedMidRun: [...toastedIdsRef.current],
    };
    setToastQueue([]);
    setLastRun(run);
    announce(`Game over. Score ${run.score}. Grade ${run.grade}.`);
    const session = sessionRef.current;
    if (!session) {
      setSaveError("That run had no server session, so it can't be saved.");
      return;
    }
    const payload: RecordPayload = {
      runToken: session.runToken,
      idempotencyKey: session.idempotencyKey,
      score: run.score,
      starsCaught: run.caught,
      bestCombo: run.bestCombo,
      durationSec: run.seconds,
      difficulty: run.difficulty,
      levelReached: run.level,
      cometsCaught: run.comets,
      starsMissed: run.missed,
      shardsHit: run.shardsHit,
      powerupsCollected: run.powerups,
      heartsLost: g.heartsLost,
      shieldBlocks: g.shieldBlocks,
      invulnerableBlocks: g.invulnerableBlocks,
      heartsGained: g.heartsGained,
      fullHeartBonuses: g.fullHeartBonuses,
      mode: config.mode,
      challengeDate: config.challenge?.date ?? null,
      conditionId: config.challenge?.condition.id ?? null,
      unlockEvents: [...crossingEventsRef.current.values()],
    };
    // Persist before sending so a failed save (or a closed tab) can
    // retry with the same idempotency key — never double-counted.
    const pending: PendingSave = { payload, savedAt: Date.now() };
    try {
      localStorage.setItem(PENDING_SAVE_KEY, JSON.stringify(pending));
    } catch {
      /* storage unavailable; in-memory retry still works */
    }
    setPendingSave(pending);
    recordRef.current(payload);
  }, [announce, setPhaseBoth, tone]);

  // --- main loop ---
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const g = world.current;

    const mq = matchMedia("(prefers-color-scheme: dark)");
    const applyPalette = () => {
      paletteRef.current = colorblindRef.current
        ? mq.matches
          ? NIGHT_CB
          : DAWN_CB
        : mq.matches
          ? NIGHT
          : DAWN;
    };
    paletteApplyRef.current = applyPalette;
    applyPalette();
    mq.addEventListener("change", applyPalette);

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const prevW = g.w;
      const prevH = g.h;
      g.w = Math.max(280, rect.width);
      g.h = Math.max(320, rect.height);
      canvas.width = Math.round(g.w * dpr);
      canvas.height = Math.round(g.h * dpr);
      canvas.style.width = `${g.w}px`;
      canvas.style.height = `${g.h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Scale the world proportionally instead of teleporting entities.
      if (prevW > 0 && (prevW !== g.w || prevH !== g.h)) {
        const sx = g.w / prevW;
        const sy = g.h / prevH;
        for (const item of g.items) {
          item.x = clamp(item.x * sx, item.r, g.w - item.r);
          item.y *= sy;
          // Daily fall speeds scale with arena height so fall time
          // (reaction time) is the same on every screen size.
          if (g.dailySchedule) item.vy *= sy;
        }
        g.orb.x = clamp(g.orb.x * sx, ORB_R, g.w - ORB_R);
        g.orb.y = clamp(g.orb.y * sy, ORB_R + 40, g.h - ORB_R);
        g.orb.tx = clamp(g.orb.tx * sx, ORB_R, g.w - ORB_R);
        g.orb.ty = clamp(g.orb.ty * sy, ORB_R + 40, g.h - ORB_R);
      }
      // Only rebuild the starfield when the area really changed, so a
      // resize drag doesn't make the background flicker every frame.
      const count = Math.round((g.w * g.h) / 6500);
      if (g.bg.length === 0 || Math.abs(count - g.bg.length) > g.bg.length * 0.25) {
        g.bg = Array.from({ length: count }, () => ({
          x: Math.random() * g.w,
          y: Math.random() * g.h,
          r: 0.6 + Math.random() * 1.5,
          phase: Math.random() * Math.PI * 2,
          speed: 0.4 + Math.random() * 1.2,
        }));
      }
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const burst = (x: number, y: number, color: string, n: number) => {
      const count = reducedMotion.current ? Math.ceil(n / 3) : n;
      for (let i = 0; i < count; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 40 + Math.random() * 160;
        g.particles.push({
          x,
          y,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp - 40,
          life: 0,
          maxLife: 0.45 + Math.random() * 0.4,
          color,
          r: 1.5 + Math.random() * 2.5,
        });
      }
    };

    const floater = (x: number, y: number, text: string, color: string) => {
      g.floaters.push({ x, y, text, color, life: 0 });
    };

    /**
     * Applies a heart loss (missed star / shard touch), honouring shield
     * and the invulnerability window. Returns true if a heart was lost.
     */
    /**
     * Applies a streak-breaking event (missed star / shard touch).
     * Rules, aligned across code, help and achievements: the streak
     * always breaks; a shield or the invulnerability window prevents
     * only the heart loss. Every event is counted exactly once —
     * heartsLost, shieldBlocks or invulnerableBlocks — so the server
     * can close the heart accounting.
     */
    const loseHeart = (x: number, y: number, label: string): boolean => {
      const pal = paletteRef.current;
      g.combo = 0;
      if (g.invulnT > 0) {
        g.invulnerableBlocks += 1;
        floater(x, y, "Grace!", pal.shield);
        syncHud();
        checkLiveRef.current();
        return false;
      }
      if (g.shield) {
        g.shield = false;
        g.shieldBlocks += 1;
        g.invulnT = 1;
        floater(x, y, "Shield saved you!", pal.shield);
        burst(x, y, pal.shield, 16);
        tone(740, 0.14, "triangle");
        announce("Your shield blocked that. No heart lost, streak reset.");
        syncHud();
        checkLiveRef.current();
        return false;
      }
      g.lives -= 1;
      g.heartsLost += 1;
      g.invulnT = INVULNERABLE_SEC;
      g.flash = 1;
      if (!reducedMotion.current) g.shake = 10;
      floater(x, y, label, pal.shard);
      tone(160, 0.22, "sawtooth", 0.05);
      try {
        navigator.vibrate?.(40);
      } catch {
        /* not supported */
      }
      announce(
        g.lives > 0
          ? `${label} ${g.lives} ${g.lives === 1 ? "heart" : "hearts"} left.`
          : "No hearts left.",
      );
      syncHud();
      if (g.lives <= 0) endGame();
      else checkLiveRef.current();
      return true;
    };

    const collect = (item: Falling) => {
      const pal = paletteRef.current;
      const diff = difficultyRef.current;
      if (item.kind === "star" || item.kind === "comet") {
        const multBefore = multiplierForCombo(g.combo);
        g.combo += 1;
        g.bestCombo = Math.max(g.bestCombo, g.combo);
        g.caught += 1;
        if (item.kind === "comet") g.comets += 1;
        const mult = multiplierForCombo(g.combo);
        const pts = pointsFor(item.kind, g.combo, diff);
        g.score += pts;
        const color = item.kind === "comet" ? pal.comet : pal.star;
        burst(item.x, item.y, color, item.kind === "comet" ? 22 : 14);
        floater(
          item.x,
          item.y - 16,
          mult > 1 ? `+${pts} ×${mult}` : `+${pts}`,
          pal.floater,
        );
        tone(520 + Math.min(g.combo, 24) * 28, 0.1);
        if (mult > multBefore) {
          showBanner(`Multiplier ×${mult}`, `${g.combo} catches in a row`);
          announce(`Multiplier up: times ${mult}.`);
          tone(784, 0.12, "triangle", 0.08, 0.02);
          tone(1046, 0.16, "triangle", 0.08, 0.12);
        }
      } else {
        // Power-up.
        g.powerups += 1;
        const color =
          item.kind === "shield"
            ? pal.shield
            : item.kind === "heart"
              ? pal.heart
              : item.kind === "slow"
                ? pal.slow
                : pal.magnet;
        burst(item.x, item.y, color, 20);
        tone(659, 0.12, "triangle");
        tone(988, 0.16, "triangle", 0.08, 0.09);
        if (item.kind === "shield") {
          g.shield = true;
          floater(item.x, item.y - 16, "Shield up!", color);
          announce("Shield up. It will block the next heart loss.");
        } else if (item.kind === "heart") {
          if (g.lives < diff.maxLives) {
            g.lives += 1;
            g.heartsGained += 1;
            floater(item.x, item.y - 16, "+1 heart", color);
            announce(`Extra heart. ${g.lives} hearts.`);
          } else {
            g.fullHeartBonuses += 1;
            const bonus = fullHeartBonus(diff);
            g.score += bonus;
            floater(item.x, item.y - 16, `Full hearts +${bonus}`, color);
            announce(`Hearts already full. Bonus ${bonus} points.`);
          }
        } else if (item.kind === "slow") {
          g.slowT = SLOW_SEC;
          floater(item.x, item.y - 16, "Slow-mo!", color);
          announce("Slow motion for a few seconds.");
        } else {
          g.magnetT = MAGNET_SEC;
          floater(item.x, item.y - 16, "Magnet!", color);
          announce("Magnet on. Stars drift toward you.");
        }
      }
      syncHud();
      // Score/streak/catch/comet/power-up thresholds cross right here.
      checkLiveRef.current();
    };

    /** Spawn x for standard modes: farthest candidate from top items. */
    const spawnX = (r: number): number => {
      const margin = r + 8;
      const span = Math.max(1, g.w - 2 * margin);
      let bestX = g.w / 2;
      let bestGap = -1;
      for (let i = 0; i < 7; i++) {
        const x = margin + Math.random() * span;
        let gap = Infinity;
        for (const item of g.items) {
          if (item.y < 130) gap = Math.min(gap, Math.abs(item.x - x));
        }
        if (gap > bestGap) {
          bestGap = gap;
          bestX = x;
        }
        if (bestGap > 90) break;
      }
      return bestX;
    };

    const spawn = (powerup: boolean) => {
      const diff = difficultyRef.current;
      let kind: ItemKind;
      if (powerup) {
        kind = "slow";
        for (let i = 0; i < POWERUP_CYCLE.length; i++) {
          const candidate = POWERUP_CYCLE[(g.powerupCycle + i) % POWERUP_CYCLE.length];
          if (!candidate) continue;
          if (candidate === "shield" && g.shield) continue;
          kind = candidate;
          g.powerupCycle = (g.powerupCycle + i + 1) % POWERUP_CYCLE.length;
          break;
        }
      } else {
        kind = pickSpawnKind(Math.random(), g.elapsed, diff);
        if (kind === "shard") {
          const shards = g.items.filter((i) => i.kind === "shard").length;
          if (shards >= diff.maxShards) kind = "star";
        }
      }
      const r = itemRadius(kind);
      const x = spawnX(r);
      g.items.push({
        x,
        y: -30,
        prevX: x,
        prevY: -30,
        vx: 0,
        vy: fallSpeed(kind, g.level, diff) * (0.88 + Math.random() * 0.27),
        r,
        kind,
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 2.4,
        phase: Math.random() * Math.PI * 2,
      });
    };

    /**
     * Daily spawn from the precomputed schedule: kind, normalized x
     * and speed jitter are fixed by the seed. Fall speed scales with
     * arena height (reference 560px) so fall time is size-invariant.
     * Slow-mo/magnet/occupancy never shift the schedule.
     */
    const spawnScheduled = (event: DailySpawnEvent) => {
      const diff = difficultyRef.current;
      const kind = event.kind;
      const r = itemRadius(kind);
      const margin = r + 8;
      const x = margin + event.xNorm * Math.max(1, g.w - 2 * margin);
      const level = levelForElapsed(event.atSec, diff);
      g.items.push({
        x,
        y: -30,
        prevX: x,
        prevY: -30,
        vx: 0,
        vy:
          fallSpeed(kind, level, diff) *
          event.speedJitter *
          (g.h / 560),
        r,
        kind,
        rot: event.rot,
        vr: event.vr,
        phase: event.phase,
      });
    };

    let raf = 0;
    let last = performance.now();

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      // Fixed-timestep simulation: real elapsed time is simulated in
      // substeps of at most 1/120s, so a low frame rate no longer
      // slows the world down (the old 50ms dt cap gave extra reaction
      // time on slow devices). A very long gap (tab switch) is capped
      // and auto-pause handles the rest.
      const rawDt = Math.min((now - last) / 1000, 0.25);
      last = now;
      const pal = paletteRef.current;
      const diff = difficultyRef.current;
      const t = now / 1000;
      const steps = Math.max(1, Math.ceil(rawDt / (1 / 120)));
      const dt = rawDt / steps;
      for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
      const phaseNow = phaseRef.current;
      const playing = phaseNow === "playing";

      // --- state updates ---
      if (phaseNow === "countdown" && !overlayRef.current) {
        g.countdown -= dt;
        const value = Math.ceil(g.countdown / (COUNTDOWN_SEC / 3));
        if (value >= 1 && value !== g.lastCountInt) {
          g.lastCountInt = value;
          setCountdownValue(value);
          tone(440, 0.1, "triangle");
        }
        if (g.countdown <= 0) {
          setPhaseBoth("playing");
          showBanner("Go!", "Catch the stars");
          tone(880, 0.18, "triangle");
          announce("Go!");
        }
      }

      if (playing || phaseNow === "countdown") {
        // Keyboard movement (also during countdown, to get into position).
        const ks = 480 * dt;
        if (g.keys.has("arrowleft") || g.keys.has("a")) g.orb.tx -= ks;
        if (g.keys.has("arrowright") || g.keys.has("d")) g.orb.tx += ks;
        if (g.keys.has("arrowup") || g.keys.has("w")) g.orb.ty -= ks;
        if (g.keys.has("arrowdown") || g.keys.has("s")) g.orb.ty += ks;
        g.orb.tx = clamp(g.orb.tx, ORB_R, g.w - ORB_R);
        g.orb.ty = clamp(g.orb.ty, ORB_R + 40, g.h - ORB_R);
      }

      if (playing) {
        g.elapsed += dt;
        const newLevel = levelForElapsed(g.elapsed, diff);
        if (newLevel > g.level) {
          g.level = newLevel;
          showBanner(`Level ${newLevel}`, "The sky speeds up");
          announce(`Level ${newLevel}.`);
          tone(587, 0.12, "triangle");
          tone(880, 0.16, "triangle", 0.08, 0.1);
          syncHud();
          checkLiveRef.current(); // level thresholds
        }
        g.slowT = Math.max(0, g.slowT - dt);
        g.magnetT = Math.max(0, g.magnetT - dt);
        g.invulnT = Math.max(0, g.invulnT - dt);

        if (g.dailySchedule) {
          const schedule = g.dailySchedule;
          while (
            schedule.regularIdx < schedule.regular.length &&
            (schedule.regular[schedule.regularIdx]?.atSec ?? Infinity) <= g.elapsed
          ) {
            const event = schedule.regular[schedule.regularIdx];
            schedule.regularIdx += 1;
            if (event) spawnScheduled(event);
          }
          while (
            schedule.powerupIdx < schedule.powerups.length &&
            (schedule.powerups[schedule.powerupIdx]?.atSec ?? Infinity) <= g.elapsed
          ) {
            const event = schedule.powerups[schedule.powerupIdx];
            schedule.powerupIdx += 1;
            if (event) spawnScheduled(event);
          }
        } else {
          const slowFactor = g.slowT > 0 ? 0.55 : 1;
          g.spawnIn -= dt * 1000 * slowFactor;
          if (g.spawnIn <= 0) {
            if (g.items.length < diff.maxActive) {
              spawn(false);
              g.spawnIn = spawnIntervalMs(g.level, diff) * (0.75 + Math.random() * 0.5);
            } else {
              g.spawnIn = 140;
            }
          }
          g.powerupIn -= dt;
          if (g.powerupIn <= 0) {
            if (g.items.length < diff.maxActive + 1) spawn(true);
            g.powerupIn = diff.powerupEverySec * (0.85 + Math.random() * 0.3);
          }
        }

        g.hudIn -= dt;
        if (g.hudIn <= 0) {
          g.hudIn = 0.25;
          syncHud();
          checkLiveRef.current(); // survival / lifetime-time thresholds
        }
      } else if (phaseNow === "ready" || phaseNow === "over") {
        // Gentle ambient starfall behind the panels.
        g.ambientIn -= dt * 1000;
        if (g.ambientIn <= 0 && g.items.length < 7) {
          const kind: ItemKind = Math.random() < 0.25 ? "comet" : "star";
          const r = 11 + Math.random() * 7;
          const x = 24 + Math.random() * Math.max(1, g.w - 48);
          g.items.push({
            x,
            y: -30,
            prevX: x,
            prevY: -30,
            vx: 0,
            vy: 45 + Math.random() * 50,
            r,
            kind,
            rot: Math.random() * Math.PI,
            vr: (Math.random() - 0.5) * 1.2,
            phase: Math.random() * Math.PI * 2,
          });
          g.ambientIn = 700 + Math.random() * 900;
        }
      }

      // Orb follows its target with a soft lag (frozen while paused).
      g.orbPrev = { x: g.orb.x, y: g.orb.y };
      if (phaseNow !== "paused") {
        const ease = 1 - Math.pow(0.0001, dt);
        g.orb.x += (g.orb.tx - g.orb.x) * ease;
        g.orb.y += (g.orb.ty - g.orb.y) * ease;
        g.trail.unshift({ x: g.orb.x, y: g.orb.y });
        if (g.trail.length > 14) g.trail.pop();
      }

      if (phaseNow !== "paused") {
        const slowFactor = playing && g.slowT > 0 ? 0.55 : 1;
        const itemDt = dt * slowFactor;
        const kept: Falling[] = [];
        for (const item of g.items) {
          item.prevX = item.x;
          item.prevY = item.y;
          // Magnet pull on scoring items.
          if (
            playing &&
            g.magnetT > 0 &&
            (item.kind === "star" || item.kind === "comet")
          ) {
            const dx = g.orb.x - item.x;
            const dy = g.orb.y - item.y;
            const dist = Math.hypot(dx, dy);
            if (dist > 1 && dist < MAGNET_RADIUS) {
              item.vx += (dx / dist) * 950 * dt;
            }
          }
          item.vx *= Math.pow(0.02, dt); // decay sideways drift
          item.x += item.vx * dt;
          if (!reducedMotion.current) {
            item.x += Math.sin(t * 2 + item.phase) * 20 * itemDt;
          }
          item.x = clamp(item.x, item.r, g.w - item.r);
          item.y += item.vy * itemDt;
          item.rot += item.vr * dt;

          if (playing && phaseRef.current === "playing") {
            const hit = relativeSweptHit(
              item.prevX,
              item.prevY,
              item.x,
              item.y,
              g.orbPrev.x,
              g.orbPrev.y,
              g.orb.x,
              g.orb.y,
              ORB_R + item.r * 0.82,
            );
            if (hit) {
              if (item.kind === "shard") {
                // Every shard touch counts (shield/invulnerability
                // prevent only the heart loss) and consumes the
                // shard, so Untouchable means never touching one.
                g.shardsHit += 1;
                burst(item.x, item.y, pal.shard, 18);
                loseHeart(item.x, item.y - 18, "Ouch!");
              } else {
                collect(item);
              }
              if (phaseRef.current !== "playing") break; // run just ended
              continue;
            }
            if (item.y > g.h + item.r + 6) {
              if (item.kind === "star") {
                g.missed += 1;
                loseHeart(item.x, g.h - 44, "Missed");
                if (phaseRef.current !== "playing") break;
              }
              // Comets, shards and power-ups may fall past for free.
              continue;
            }
          } else if (item.y > g.h + item.r + 6) {
            continue;
          }
          kept.push(item);
        }
        g.items = phaseRef.current === "over" && playing ? [] : kept;

        g.particles = g.particles.filter((p) => {
          p.life += dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.vy += 260 * dt;
          return p.life < p.maxLife;
        });
        g.floaters = g.floaters.filter((f) => {
          f.life += dt;
          f.y -= 44 * dt;
          return f.life < 0.9;
        });
        g.shake = Math.max(0, g.shake - dt * 42);
        g.flash = Math.max(0, g.flash - dt * 2.4);
      }

      } // end fixed-timestep substeps
      const phaseNow = phaseRef.current;
      const playing = phaseNow === "playing";

      // --- draw ---
      ctx.save();
      if (g.shake > 0) {
        ctx.translate((Math.random() - 0.5) * g.shake, (Math.random() - 0.5) * g.shake);
      }
      const grad = ctx.createLinearGradient(0, 0, 0, g.h);
      grad.addColorStop(0, pal.skyTop);
      grad.addColorStop(1, pal.skyBottom);
      ctx.fillStyle = grad;
      ctx.fillRect(-16, -16, g.w + 32, g.h + 32);

      for (const [nx, ny, nr, nc] of [
        [g.w * 0.22, g.h * 0.24, g.w * 0.55, pal.nebulaA],
        [g.w * 0.82, g.h * 0.62, g.w * 0.5, pal.nebulaB],
      ] as const) {
        const ng = ctx.createRadialGradient(nx, ny, 0, nx, ny, nr);
        ng.addColorStop(0, nc);
        ng.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = ng;
        ctx.fillRect(0, 0, g.w, g.h);
      }

      // Crescent moon, top-right, behind everything that falls.
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = pal.moon;
      ctx.shadowColor = pal.moon;
      ctx.shadowBlur = 24;
      ctx.beginPath();
      ctx.arc(g.w - 52, 54, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      // Cut the crescent with sky-coloured paint (destination-out would
      // punch through to the page behind the arena).
      const cut = ctx.createLinearGradient(0, 0, 0, g.h);
      cut.addColorStop(0, pal.skyTop);
      cut.addColorStop(1, pal.skyBottom);
      ctx.fillStyle = cut;
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(g.w - 40, 46, 19, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Horizon glow along the floor of the sky.
      const hg = ctx.createLinearGradient(0, g.h - 90, 0, g.h);
      hg.addColorStop(0, "rgba(0,0,0,0)");
      hg.addColorStop(1, pal.nebulaB);
      ctx.fillStyle = hg;
      ctx.fillRect(0, g.h - 90, g.w, 90);

      for (const s of g.bg) {
        ctx.globalAlpha = reducedMotion.current
          ? 0.7
          : 0.35 + 0.65 * Math.abs(Math.sin(t * s.speed + s.phase));
        ctx.fillStyle = pal.bgStar;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
        if (s.r > 1.7) {
          const glint = s.r * 3.4;
          ctx.strokeStyle = pal.bgStar;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(s.x - glint, s.y);
          ctx.lineTo(s.x + glint, s.y);
          ctx.moveTo(s.x, s.y - glint);
          ctx.lineTo(s.x, s.y + glint);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      for (const item of g.items) {
        ctx.save();
        ctx.translate(item.x, item.y);
        if (item.kind === "shard") {
          ctx.rotate(item.rot);
          ctx.fillStyle = pal.shard;
          ctx.shadowColor = pal.shard;
          ctx.shadowBlur = 12;
          ctx.beginPath();
          ctx.moveTo(0, -item.r);
          ctx.lineTo(item.r * 0.72, item.r * 0.8);
          ctx.lineTo(-item.r * 0.72, item.r * 0.8);
          ctx.closePath();
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.strokeStyle = pal.edge;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        } else if (item.kind === "star" || item.kind === "comet") {
          ctx.rotate(item.rot);
          const color = item.kind === "comet" ? pal.comet : pal.star;
          if (item.kind === "comet") {
            const tg = ctx.createLinearGradient(0, -item.r * 3.2, 0, 0);
            tg.addColorStop(0, "rgba(0,0,0,0)");
            tg.addColorStop(1, color);
            ctx.fillStyle = tg;
            ctx.globalAlpha = 0.5;
            ctx.beginPath();
            ctx.moveTo(-item.r * 0.45, 0);
            ctx.lineTo(0, -item.r * 3.2);
            ctx.lineTo(item.r * 0.45, 0);
            ctx.closePath();
            ctx.fill();
            ctx.globalAlpha = 1;
          }
          ctx.fillStyle = color;
          ctx.shadowColor = color;
          ctx.shadowBlur = 16;
          starPath(ctx, item.r);
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.strokeStyle = pal.edge;
          ctx.lineWidth = 1.5;
          ctx.stroke();
          // Bright core so catches read at a glance.
          ctx.fillStyle = pal.orbCore;
          ctx.globalAlpha = 0.85;
          starPath(ctx, item.r * 0.42);
          ctx.fill();
          ctx.globalAlpha = 1;
        } else {
          const color =
            item.kind === "shield"
              ? pal.shield
              : item.kind === "heart"
                ? pal.heart
                : item.kind === "slow"
                  ? pal.slow
                  : pal.magnet;
          drawPowerup(ctx, item.kind, item.r * 0.82, color);
        }
        ctx.restore();
      }

      const showOrb =
        phaseNow === "playing" || phaseNow === "paused" || phaseNow === "countdown";
      if (showOrb) {
        if (g.magnetT > 0 && playing) {
          ctx.strokeStyle = pal.magnet;
          ctx.globalAlpha = 0.28;
          ctx.lineWidth = 2;
          ctx.setLineDash([6, 8]);
          ctx.beginPath();
          ctx.arc(g.orb.x, g.orb.y, MAGNET_RADIUS, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
        if (!reducedMotion.current) {
          g.trail.forEach((p, i) => {
            ctx.globalAlpha = 0.16 * (1 - i / g.trail.length);
            ctx.fillStyle = pal.orbGlow;
            ctx.beginPath();
            ctx.arc(p.x, p.y, ORB_R * (1 - i / (g.trail.length * 1.4)), 0, Math.PI * 2);
            ctx.fill();
          });
          ctx.globalAlpha = 1;
        }
        // Blink while invulnerable so the grace window is visible.
        const blink =
          g.invulnT > 0 && playing && Math.floor(t * 9) % 2 === 0 ? 0.45 : 1;
        ctx.globalAlpha = blink;
        const og = ctx.createRadialGradient(
          g.orb.x - 8,
          g.orb.y - 8,
          2,
          g.orb.x,
          g.orb.y,
          ORB_R,
        );
        og.addColorStop(0, pal.orbCore);
        og.addColorStop(1, pal.orbGlow);
        ctx.fillStyle = og;
        ctx.shadowColor = pal.orbGlow;
        ctx.shadowBlur = 26;
        ctx.beginPath();
        ctx.arc(g.orb.x, g.orb.y, ORB_R, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.save();
        ctx.translate(g.orb.x, g.orb.y);
        ctx.fillStyle = pal.star;
        starPath(ctx, ORB_R * 0.52);
        ctx.fill();
        ctx.restore();
        ctx.strokeStyle = pal.star;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(
          g.orb.x,
          g.orb.y,
          ORB_R + 5 + (reducedMotion.current ? 0 : Math.sin(t * 4) * 1.6),
          0,
          Math.PI * 2,
        );
        ctx.stroke();
        if (g.shield) {
          ctx.strokeStyle = pal.shield;
          ctx.lineWidth = 3;
          ctx.globalAlpha = blink * 0.9;
          ctx.beginPath();
          ctx.arc(g.orb.x, g.orb.y, ORB_R + 12, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      for (const p of g.particles) {
        ctx.globalAlpha = 1 - p.life / p.maxLife;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      ctx.font = "700 17px ui-rounded, system-ui, sans-serif";
      ctx.textAlign = "center";
      for (const f of g.floaters) {
        ctx.globalAlpha = 1 - f.life / 0.9;
        ctx.fillStyle = f.color;
        ctx.strokeStyle = "rgba(5,8,30,0.55)";
        ctx.lineWidth = 3;
        ctx.strokeText(f.text, clamp(f.x, 56, g.w - 56), f.y);
        ctx.fillText(f.text, clamp(f.x, 56, g.w - 56), f.y);
      }
      ctx.globalAlpha = 1;

      if (playing && g.slowT > 0) {
        ctx.fillStyle = pal.slow;
        ctx.globalAlpha = 0.07;
        ctx.fillRect(0, 0, g.w, g.h);
        ctx.globalAlpha = 1;
      }
      if (g.flash > 0 && !reducedMotion.current) {
        ctx.strokeStyle = pal.shard;
        ctx.globalAlpha = g.flash * 0.7;
        ctx.lineWidth = 10;
        ctx.strokeRect(0, 0, g.w, g.h);
        ctx.globalAlpha = 1;
      }
      ctx.restore();
    };
    raf = requestAnimationFrame(frame);

    const onVis = () => {
      if (!document.hidden) return;
      if (phaseRef.current === "playing" || phaseRef.current === "countdown") {
        pauseGame();
      }
    };
    const onBlur = () => {
      g.keys.clear();
      if (phaseRef.current === "playing") pauseGame();
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("blur", onBlur);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mq.removeEventListener("change", applyPalette);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("blur", onBlur);
    };
  }, [announce, endGame, goToMenu, pauseGame, setPhaseBoth, showBanner, syncHud, tone]);

  // --- keyboard ---
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const target = e.target as HTMLElement | null;
      const onControl = Boolean(
        target?.closest("button, input, select, textarea, [contenteditable]"),
      );
      if (k.startsWith("arrow")) e.preventDefault();
      if ((k === " " || k === "enter") && !onControl) {
        e.preventDefault();
        if (phaseRef.current === "ready" || phaseRef.current === "over") void startGame();
        else if (phaseRef.current === "playing") pauseGame();
        else if (phaseRef.current === "paused") resumeGame();
        return;
      }
      if (k === "p") {
        if (phaseRef.current === "playing") pauseGame();
        else if (phaseRef.current === "paused") resumeGame();
        return;
      }
      if (k === "escape") {
        if (phaseRef.current === "playing") pauseGame();
        else if (phaseRef.current === "paused") resumeGame();
        else if (phaseRef.current === "countdown") goToMenu();
        return;
      }
      if (k === "m" && !onControl) {
        toggleSound();
        return;
      }
      if (k === "n" && !onControl) {
        toggleMusic();
        return;
      }
      world.current.keys.add(k);
    };
    const up = (e: KeyboardEvent) => world.current.keys.delete(e.key.toLowerCase());
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [goToMenu, pauseGame, resumeGame, startGame, toggleMusic, toggleSound]);

  // Move focus to the panel's primary action when a panel appears.
  useEffect(() => {
    if (phase === "playing" || phase === "countdown") return;
    const el = wrapRef.current?.querySelector<HTMLElement>("[data-autofocus='true']");
    el?.focus({ preventScroll: true });
  }, [phase, overlay]);

  useEffect(
    () => () => {
      if (bannerTimeoutRef.current) clearTimeout(bannerTimeoutRef.current);
    },
    [],
  );

  // --- pointer ---
  const moveOrbTo = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (phaseRef.current !== "playing" && phaseRef.current !== "countdown") return;
    const rect = e.currentTarget.getBoundingClientRect();
    const g = world.current;
    // On touch, float the orb above the fingertip so it stays visible.
    const lift = e.pointerType === "mouse" ? 0 : 64;
    g.orb.tx = clamp(e.clientX - rect.left, ORB_R, g.w - ORB_R);
    g.orb.ty = clamp(e.clientY - rect.top - lift, ORB_R + 40, g.h - ORB_R);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    activePointerRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* capture unsupported */
    }
    moveOrbTo(e);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    // Mouse steers on hover; touch/pen steer while pressed (drag).
    if (e.pointerType === "mouse" || activePointerRef.current === e.pointerId) {
      moveOrbTo(e);
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current === e.pointerId) activePointerRef.current = null;
  };

  const difficulty = DIFFICULTIES[difficultyId];
  const bestInMode = scores.data?.bestByDifficulty[difficultyId] ?? 0;
  const bestOverall = scores.data?.best ?? 0;
  // HUD presentation only: shrink the score / heart glyphs as they
  // grow so the equal score and hearts cells never overflow (a
  // five-figure score, Calm's five hearts plus a shield).
  const scoreText = hud.score.toLocaleString();
  const scoreSizeClass =
    scoreText.length >= 7
      ? "text-lg"
      : scoreText.length >= 6
        ? "text-xl"
        : scoreText.length >= 5
          ? "text-2xl"
          : "text-[28px]";
  const heartSlots = Math.max(hud.startLives, hud.lives);
  const heartGlyphCount = heartSlots + (hud.shield ? 1 : 0);
  const heartSizeClass =
    heartGlyphCount >= 6
      ? "text-sm"
      : heartGlyphCount >= 5
        ? "text-base"
        : heartGlyphCount >= 4
          ? "text-lg"
          : "text-[22px]";
  const mult = multiplierForCombo(hud.combo);
  const toNextMult = catchesToNextMultiplier(hud.combo);
  const filteredRecent = scores.data?.recent ?? [];
  const changeScoresFilter = (filter: ScoresFilter) => {
    setScoresFilter(filter);
    scoresFilterRef.current = filter;
    setRecentLimit(15);
    recentLimitRef.current = 15;
    void queryClient.invalidateQueries({ queryKey: ["scores"] });
  };
  const loadMoreRecent = () => {
    const next = recentLimit + 15;
    setRecentLimit(next);
    recentLimitRef.current = next;
    void queryClient.invalidateQueries({ queryKey: ["scores"] });
  };
  const retryPendingSave = () => {
    if (pendingSave) record.mutate(pendingSave.payload);
  };
  const discardPendingSave = () => {
    try {
      localStorage.removeItem(PENDING_SAVE_KEY);
    } catch {
      /* storage unavailable */
    }
    setPendingSave(null);
    setSaveError("");
  };
  const toggleColorblind = () => {
    const next = !colorblindRef.current;
    colorblindRef.current = next;
    setColorblind(next);
    try {
      localStorage.setItem("starfall-colorblind", next ? "on" : "off");
    } catch {
      /* storage unavailable */
    }
    paletteApplyRef.current();
    announce(next ? "Colour-vision palette on." : "Colour-vision palette off.");
  };


  const savePlayerName = async () => {
    const name = playerName.trim().slice(0, 24);
    if (!name) {
      setNameStatus("Enter a name first.");
      return;
    }
    try {
      const saved = await api.setDisplayName({ name });
      setPlayerName(saved.name);
      setPlayerNameState(saved.name);
      setNameStatus("Saved — this name shows on the leaderboard.");
      void queryClient.invalidateQueries({ queryKey: ["leaderboard"] });
    } catch (error) {
      setNameStatus(
        error instanceof Error ? error.message : "Couldn't save that name.",
      );
    }
  };

  return (
    <OneScreen maxWidth="36rem" className="starfall-shell text-[var(--text)]">
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      {/* HUD — one unified bar, same inset as the arena below.
          Score and hearts are equal cells with identical centred
          label/value rows; the mode pill + best line form one
          vertically centred group between hairline dividers, so
          nothing floats and no dead space collects underneath. */}
      <header className="px-3 pt-2 sm:px-4 sm:pt-3">
        <div className="sf-hud grid grid-cols-[5.25rem_minmax(0,1fr)_5.25rem] items-stretch overflow-hidden rounded-2xl sm:grid-cols-[6.5rem_minmax(0,1fr)_6.5rem]">
          <div className="flex min-w-0 flex-col items-center justify-center px-2 py-1.5 text-center">
            <p className="sf-eyebrow flex h-3.5 items-center justify-center text-[var(--dim)]">
              Score
            </p>
            <p
              className={`mt-0.5 flex h-7 items-center justify-center font-display leading-none font-bold tabular-nums ${scoreSizeClass}`}
            >
              {scoreText}
            </p>
          </div>
          <div className="sf-hud-centre flex min-w-0 flex-col items-center justify-center gap-1 px-2 py-1.5 text-center sm:px-3">
            <span className="sf-hud-mode flex h-[26px] max-w-full items-center justify-center rounded-full px-2.5 text-center text-xs leading-none font-bold whitespace-nowrap tabular-nums sm:px-3 sm:text-sm">
              <span className="truncate">
                {runMode === "daily"
                  ? `Daily · ${dailyConditionName}`
                  : difficulty.label}{" "}
                · Lv {hud.level} · {formatTime(hud.elapsed)}
              </span>
            </span>
            <span className="block w-full truncate text-center text-[11px] leading-[14px] font-medium text-[var(--dim)] tabular-nums sm:text-xs">
              {runMode === "daily"
                ? daily.data?.bestToday != null
                  ? `Today's daily best ${daily.data.bestToday.toLocaleString()}`
                  : "No daily score yet today"
                : bestInMode > 0
                  ? `${difficulty.label} best ${bestInMode.toLocaleString()}`
                  : "No score in this mode yet"}
            </span>
          </div>
          <div className="flex min-w-0 flex-col items-center justify-center px-2 py-1.5 text-center">
            <p className="sf-eyebrow flex h-3.5 items-center justify-center text-[var(--dim)]">
              Hearts
            </p>
            <p
              className={`mt-0.5 flex h-7 items-center justify-center gap-[2px] leading-none whitespace-nowrap [text-shadow:0_1px_6px_var(--shadow)] ${heartSizeClass}`}
              role="img"
              aria-label={`${hud.lives} hearts left${hud.shield ? ", shield up" : ""}`}
            >
              {Array.from({ length: heartSlots }, (_, i) => (
                <span
                  key={i}
                  aria-hidden="true"
                  className={i < hud.lives ? "text-[var(--rose)]" : "text-[var(--border)] opacity-50"}
                >
                  ♥
                </span>
              ))}
              {hud.shield && (
                <span aria-hidden="true" className="ml-0.5 text-[var(--cyan)]">
                  ⛨
                </span>
              )}
            </p>
          </div>
        </div>
      </header>

      {/* Streak / hint strip — fixed height so the arena never
          jumps, same side inset as the HUD bar and arena. The hint
          is centred as a block (not a flex item that can drift
          left), with a shorter form on narrow phones so it never
          truncates or crowds the bar above. */}
      <div
        className="flex h-8 items-center justify-center gap-3 px-3 sm:px-4"
        aria-hidden={hud.combo < 2}
      >
        {hud.combo >= 2 && (phase === "playing" || phase === "paused") ? (
          <>
            <span className="sf-glass inline-flex h-6 min-w-[7rem] shrink-0 items-center justify-center rounded-full px-2.5 text-center text-xs leading-none font-bold whitespace-nowrap text-[var(--gold)] tabular-nums sm:text-[13px]">
              {hud.combo} in a row{mult > 1 ? ` · ×${mult}` : ""}
            </span>
            <div
              className="sf-glass h-2.5 flex-1 overflow-hidden rounded-full"
              role="progressbar"
              aria-label={
                toNextMult > 0
                  ? `${toNextMult} more catches to raise the multiplier`
                  : "Maximum multiplier"
              }
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(comboProgress(hud.combo) * 100)}
            >
              <div
                className="sf-progress h-full rounded-full transition-[width] duration-200"
                style={{ width: `${comboProgress(hud.combo) * 100}%` }}
              />
            </div>
            <span className="min-w-[3.25rem] shrink-0 text-right text-xs whitespace-nowrap text-[var(--dim)] tabular-nums">
              {toNextMult > 0 ? `${toNextMult} to ×${mult + 1}` : "max ×5"}
            </span>
          </>
        ) : (
          <p className="w-full truncate text-center text-[11px] leading-none font-medium tracking-wide text-[var(--dim)] sm:text-xs">
            {phase === "playing" ? (
              "Catch stars · dodge shards · comets are bonus"
            ) : (
              <>
                <span className="min-[380px]:hidden">
                  Drag or use WASD / arrows to move
                </span>
                <span className="hidden min-[380px]:inline">
                  Mouse, touch-drag, or WASD / arrow keys move the orb
                </span>
              </>
            )}
          </p>
        )}
      </div>

      {/* Arena */}
      <OneScreen.Fill className="px-3 sm:px-4">
        <div
          ref={wrapRef}
          className="relative h-full w-full overflow-hidden rounded-[1.75rem] border border-[var(--border)] shadow-[0_18px_45px_var(--shadow)] ring-1 ring-white/25"
        >
          <canvas
            ref={canvasRef}
            tabIndex={0}
            aria-label="Starfall game arena. Move with the mouse, drag on touch, or use WASD and arrow keys to catch falling stars and dodge shards."
            className="block touch-none select-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            onContextMenu={(e) => e.preventDefault()}
          />
          {/* Inner vignette: depth without touching gameplay. */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[1.75rem] shadow-[inset_0_0_60px_rgba(5,8,30,0.35)]"
          />

          {/* Active power-up timers */}
          {(hud.slowSec > 0 || hud.magnetSec > 0) && phase === "playing" && (
            <div className="pointer-events-none absolute top-3 left-3 flex flex-wrap gap-2">
              {hud.slowSec > 0 && (
                <span className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-white/25 bg-black/50 px-3 py-1.5 text-xs leading-none font-bold text-[#d8ccff] shadow-lg backdrop-blur-sm tabular-nums">
                  ◷ Slow-mo {hud.slowSec}s
                </span>
              )}
              {hud.magnetSec > 0 && (
                <span className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-white/25 bg-black/50 px-3 py-1.5 text-xs leading-none font-bold text-[#ffd9ae] shadow-lg backdrop-blur-sm tabular-nums">
                  ∩ Magnet {hud.magnetSec}s
                </span>
              )}
            </div>
          )}

          {/* On-track indicators: provisional pace toward end-of-run
              achievements. Clearly labelled, never "unlocked", and
              cleared the moment a miss/shard voids the condition. */}
          {onTrack.length > 0 &&
            (phase === "playing" || phase === "paused") && (
              <div className="pointer-events-none absolute right-3 bottom-3 z-10 flex max-w-[13rem] flex-col items-end gap-1.5">
                {onTrack.map((indicator) => (
                  <span
                    key={indicator.achievement.id}
                    className="starfall-toast inline-flex min-h-8 items-center justify-end gap-1.5 rounded-2xl border border-white/25 bg-black/55 px-3 py-1.5 text-right text-xs leading-snug font-semibold text-white shadow-lg backdrop-blur-sm tabular-nums"
                  >
                    <span aria-hidden="true" className="shrink-0 text-[var(--gold)]">
                      ◐
                    </span>
                    On track: {indicator.achievement.name} · {indicator.detail}
                  </span>
                ))}
              </div>
            )}

          {/* Mid-run achievement toast / hint: non-blocking, queued one
              at a time, held while paused. Announcements go through the
              polite live region at the top of the page. */}
          {currentToast &&
            (phase === "playing" || phase === "countdown" || phase === "paused") && (
              <div
                key={currentToast.key}
                className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center px-3"
              >
                <div
                  className={`starfall-toast flex w-full max-w-sm items-center gap-3 rounded-2xl px-4 py-3 shadow-xl ${
                    currentToast.kind === "unlock"
                      ? "sf-panel border"
                      : "border border-white/25 bg-black/55 backdrop-blur-sm"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="sf-glass flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 text-lg font-bold"
                    style={{
                      borderColor: TIER_COLOR[currentToast.achievement.tier],
                      color: TIER_COLOR[currentToast.achievement.tier],
                    }}
                  >
                    {currentToast.achievement.glyph}
                  </span>
                  <span className="min-w-0 flex-1 text-left">
                    <span
                      className={`block text-[11px] leading-tight font-bold tracking-wide uppercase ${
                        currentToast.kind === "unlock"
                          ? "text-[var(--gold)]"
                          : "text-white/75"
                      }`}
                    >
                      {currentToast.kind === "unlock"
                        ? "Achievement unlocked"
                        : "Close to unlocking"}
                    </span>
                    <span
                      className={`block truncate font-display text-[15px] leading-tight font-bold ${
                        currentToast.kind === "unlock" ? "" : "text-white"
                      }`}
                    >
                      {currentToast.achievement.name}
                      {currentToast.kind === "hint" && currentToast.progress
                        ? ` · ${currentToast.progress}`
                        : ""}
                    </span>
                    {currentToast.kind === "unlock" && (
                      <span className="mt-0.5 block text-xs leading-snug text-[var(--dim)]">
                        Banked when this run ends
                      </span>
                    )}
                  </span>
                </div>
              </div>
            )}

          {banner && phase === "playing" && (
            <div
              key={banner.id}
              className="pointer-events-none absolute inset-x-0 top-[16%] flex flex-col items-center px-3"
            >
              <p className="starfall-banner max-w-full rounded-full border border-white/25 bg-black/40 px-6 py-2 text-center font-display text-3xl leading-tight font-bold text-white shadow-xl backdrop-blur-sm tabular-nums sm:text-4xl">
                {banner.text}
              </p>
              {banner.sub && (
                <p className="mt-2 max-w-full rounded-full bg-black/35 px-3.5 py-1.5 text-center text-sm leading-snug font-semibold text-white/95 tabular-nums">
                  {banner.sub}
                </p>
              )}
            </div>
          )}

          {phase === "countdown" && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[radial-gradient(60%_50%_at_50%_45%,transparent,rgba(5,8,30,0.45))]">
              <p
                key={countdownValue}
                className="starfall-banner flex h-36 w-36 items-center justify-center rounded-full border-2 border-white/40 bg-black/35 pb-2 font-display text-8xl leading-none font-bold text-white shadow-[0_0_60px_rgba(255,209,102,0.45)] backdrop-blur-sm tabular-nums"
                aria-hidden="true"
              >
                {countdownValue}
              </p>
              <p className="mx-3 max-w-sm rounded-full bg-black/40 px-4 py-2 text-center text-sm leading-snug font-semibold text-white/95">
                {runMode === "daily"
                  ? `Daily · ${dailyConditionName} — same sky for everyone today`
                  : `${difficulty.label} mode — get into position`}
              </p>
            </div>
          )}

          {overlay === "scores" && (
            <Panel label="Scores, leaderboard, and daily challenge">
              <h2 className="w-full max-w-sm text-center font-display text-[28px] leading-tight font-bold">Scores</h2>
              <div
                className="flex w-full max-w-sm rounded-full bg-[var(--inset)] p-1 shadow-inner"
                role="tablist"
                aria-label="Scores sections"
              >
                {(
                  [
                    ["runs", "Your runs"],
                    ["leaderboard", "Leaderboard"],
                    ["daily", "Daily"],
                  ] as [ScoresTab, string][]
                ).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={scoresTab === tab}
                    onClick={() => setScoresTab(tab)}
                    className={`min-h-11 min-w-0 flex-1 rounded-full px-2 py-2 text-[13px] font-bold whitespace-nowrap active:scale-95 sm:text-sm ${
                      scoresTab === tab
                        ? "sf-primary"
                        : "text-[var(--dim)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {scoresTab === "leaderboard" && (
                <LeaderboardPanel
                  data={leaderboard.data}
                  isPending={leaderboard.isPending}
                  error={leaderboard.isError ? leaderboard.error : null}
                />
              )}

              {scoresTab === "daily" && (
                <DailyPanel
                  data={daily.data}
                  isPending={daily.isPending}
                  error={daily.isError ? daily.error : null}
                  leaderboard={leaderboard.data}
                  onPlayDaily={() => void startDaily()}
                />
              )}

              {scoresTab === "runs" && (
                <>
                  <div className="grid w-full max-w-sm grid-cols-5 gap-1.5" role="group" aria-label="Filter runs by difficulty">
                    {(["all", "calm", "classic", "blitz", "daily"] as ScoresFilter[]).map((f) => (
                      <button
                        key={f}
                        type="button"
                        aria-pressed={scoresFilter === f}
                        onClick={() => changeScoresFilter(f)}
                        className={`min-h-11 min-w-0 rounded-full px-1 py-2 text-[13px] font-semibold capitalize active:scale-95 sm:text-sm ${
                          scoresFilter === f
                            ? "sf-primary"
                            : "sf-chip"
                        }`}
                      >
                        {f}
                      </button>
                    ))}
                  </div>
                  {scores.isPending ? (
                    <p className="flex min-h-24 w-full max-w-sm items-center justify-center gap-2 text-center text-[var(--dim)]" role="status"><span aria-hidden="true" className="sf-loading-star text-xl leading-none">★</span> Loading…</p>
                  ) : scores.isError ? (
                    <p role="alert" className="sf-error flex min-h-16 w-full max-w-sm items-center justify-center rounded-2xl px-4 py-3 text-center text-sm leading-relaxed font-semibold text-[var(--rose)]">
                      Couldn't load scores. {scores.error.message}
                    </p>
                  ) : scores.data && scores.data.gamesPlayed > 0 ? (
                    <>
                      <p className="sf-card w-full max-w-sm rounded-2xl px-4 py-3 text-center text-sm leading-relaxed font-medium text-[var(--dim)] tabular-nums">
                        {scores.data.gamesPlayed}{" "}
                        {scores.data.gamesPlayed === 1 ? "game" : "games"} · avg{" "}
                        {scores.data.averageScore.toLocaleString()} ·{" "}
                        {scores.data.totalStars.toLocaleString()} caught · best streak{" "}
                        {scores.data.bestCombo} · {formatTime(scores.data.totalDurationSec)}{" "}
                        aloft
                      </p>
                      {filteredRecent.length > 0 ? (
                        <ul className="w-full max-w-sm space-y-1.5">
                          {filteredRecent.map((r) => (
                            <li
                              key={r.id}
                              className="sf-row flex min-h-14 flex-col justify-center gap-0.5 rounded-xl px-3.5 py-2.5"
                            >
                              <span className="flex items-center gap-2">
                                <span className="font-display text-lg leading-none font-bold tabular-nums">
                                  {r.score.toLocaleString()}
                                </span>
                                {r.score ===
                                  (r.mode === "daily"
                                    ? scores.data.bestDaily
                                    : scores.data.bestByDifficulty[r.difficulty]) &&
                                  r.score > 0 && (
                                    <span className="sf-medallion inline-flex min-h-5 items-center rounded-full px-2 py-0.5 text-[10px] leading-none font-bold tracking-wide">
                                      BEST
                                    </span>
                                  )}
                                {r.mode === "daily" && (
                                  <span className="text-[11px] leading-none font-bold tracking-wide text-[var(--cyan)]">
                                    {r.rankedDaily ? "DAILY · RANKED" : "DAILY · PRACTICE"}
                                  </span>
                                )}
                                <span className="ml-auto shrink-0 text-xs text-[var(--dim)] tabular-nums">
                                  {new Date(r.createdAt).toLocaleDateString(undefined, {
                                    month: "short",
                                    day: "numeric",
                                  })}
                                </span>
                              </span>
                              <span className="text-xs leading-snug text-[var(--dim)] tabular-nums">
                                <span className="capitalize">{r.difficulty}</span> · Lv{" "}
                                {r.levelReached} · {r.starsCaught}★ · streak {r.bestCombo} ·{" "}
                                {formatTime(r.durationSec)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="sf-empty flex min-h-20 w-full max-w-sm items-center justify-center rounded-2xl px-5 py-5 text-center text-sm leading-relaxed text-[var(--dim)]">
                          No {scoresFilter} runs yet.
                        </p>
                      )}
                      {scores.data.recentTotal > filteredRecent.length && (
                        <button
                          type="button"
                          onClick={loadMoreRecent}
                          className="sf-chip min-h-11 min-w-44 rounded-full px-5 py-2 text-sm font-semibold active:scale-95"
                        >
                          Load more ({filteredRecent.length} of {scores.data.recentTotal})
                        </button>
                      )}
                      <div className="flex w-full max-w-sm flex-col items-center gap-1">
                        <button
                          type="button"
                          onClick={() => verifyStats.mutate()}
                          disabled={verifyStats.isPending}
                          className="sf-link min-h-11 px-4 text-sm font-semibold disabled:opacity-50"
                        >
                          {verifyStats.isPending
                            ? "Verifying saved stats…"
                            : "Verify saved stats"}
                        </button>
                        {verifyResult && (
                          <p className="w-full max-w-sm text-center text-xs leading-relaxed text-[var(--dim)]" role="status">
                            {verifyResult}
                          </p>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="sf-empty flex min-h-20 w-full max-w-sm items-center justify-center rounded-2xl px-5 py-5 text-center text-sm leading-relaxed text-[var(--dim)]">
                      No runs yet — your scores will land here after your first game.
                    </p>
                  )}
                </>
              )}
              <button
                type="button"
                data-autofocus="true"
                onClick={() => setOverlay(null)}
                className="sf-primary min-h-11 w-full max-w-sm rounded-full px-6 py-2.5 font-display font-bold active:scale-95"
              >
                Back
              </button>
            </Panel>
          )}

          {overlay === "achievements" && (
            <AchievementsPanel
              data={achievements.data}
              isPending={achievements.isPending}
              error={achievements.isError ? achievements.error : null}
              onClose={() => setOverlay(null)}
            />
          )}

          {overlay === "help" && (
            <Panel label="How to play Starfall">
              <h2 className="w-full max-w-sm text-center font-display text-[28px] leading-tight font-bold">How to play</h2>
              <Legend />
              <ul className="w-full max-w-sm list-disc space-y-2.5 pl-5 text-left text-sm leading-relaxed text-[var(--dim)] marker:text-[var(--gold)]">
                <li>Missing a golden star or touching a shard costs one heart and breaks your streak.</li>
                <li>Comets are pure bonus — let one fall and nothing happens. Accuracy counts golden stars only.</li>
                <li>Every 8 catches in a row raises your multiplier, up to ×5.</li>
                <li>A shield or the brief blink after a loss prevents the heart loss only — the streak still breaks, and a shard touch still counts against Untouchable.</li>
                <li>Levels speed the sky up. Blitz pays double points.</li>
                <li>
                  Achievements toast the moment you cross a threshold mid-run
                  and bank when the run ends; accuracy and grade ones are
                  judged at game over, with "on track" pace indicators while
                  you're heading toward them. Tap ★ below for your progress.
                </li>
                <li>
                  The daily challenge gives everyone the same seeded sky and
                  condition each day (midnight to midnight, Asia/Colombo).
                  Your first started attempt each day is the ranked attempt;
                  later attempts are practice. Daily scores never count as
                  Classic records, but they do count toward lifetime totals
                  and achievements. Finish a daily run to keep your streak.
                </li>
                <li>
                  The leaderboard ranks each player's best run saved on this
                  site — overall and per difficulty (standard modes), and
                  today's ranked daily attempts. Ties break by streak, then
                  accuracy, then shorter run. Every run is started and
                  validated by the server, so scores can't be replayed or
                  backfilled.
                </li>
              </ul>
              <div className="sf-card flex w-full max-w-sm flex-col items-stretch gap-3 rounded-2xl px-4 py-4">
                <div className="flex w-full flex-col gap-2">
                  <label
                    htmlFor="starfall-player-name"
                    className="font-display font-bold"
                  >
                    Leaderboard name
                  </label>
                  <div className="flex w-full items-center gap-2">
                    <input
                      id="starfall-player-name"
                      type="text"
                      value={playerName}
                      maxLength={24}
                      placeholder="Anonymous player"
                      autoComplete="nickname"
                      onChange={(e) => {
                        setPlayerNameState(e.target.value);
                        setNameStatus("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void savePlayerName();
                      }}
                      className="min-h-11 min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--inset)] px-4 py-2 text-sm font-semibold text-[var(--text)] placeholder:text-[var(--dim)]"
                    />
                    <button
                      type="button"
                      onClick={() => void savePlayerName()}
                      className="sf-primary min-h-11 shrink-0 rounded-full px-4 py-2 text-sm font-bold active:scale-95"
                    >
                      Save
                    </button>
                  </div>
                  <p className="text-left text-xs leading-relaxed text-[var(--dim)]" role="status">
                    {nameStatus ||
                      "Shown next to your scores. Your progress is tied to this browser — no account needed."}
                  </p>
                </div>
                <div className="flex w-full items-center justify-between gap-3">
                  <span className="font-display font-bold">Music</span>
                  <button
                    type="button"
                    onClick={toggleMusic}
                    aria-pressed={musicOn}
                    aria-label={musicOn ? "Turn music off" : "Turn music on"}
                    className={`min-h-11 min-w-[5.5rem] rounded-full px-4 py-1.5 text-sm font-bold active:scale-95 ${
                      musicOn
                        ? "sf-primary"
                        : "sf-chip"
                    }`}
                  >
                    {musicOn ? "♫ On" : "♫ Off"}
                  </button>
                </div>
                <label className="flex min-h-11 w-full items-center gap-3 text-sm text-[var(--dim)]">
                  <span className="w-14 shrink-0 font-semibold">Volume</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={Math.round(musicVolume * 100)}
                    onChange={(e) => setMusicVolume(Number(e.target.value) / 100)}
                    aria-label="Music volume"
                    className="min-w-0 flex-1 accent-[var(--accent)]"
                  />
                  <span className="w-11 shrink-0 text-right tabular-nums">
                    {Math.round(musicVolume * 100)}%
                  </span>
                </label>
                <p className="text-left text-xs leading-relaxed text-[var(--dim)]">
                  A generative track, separate from sound effects. It ducks
                  in menus and pause; N toggles it, M toggles effects.
                </p>
                <div className="flex w-full items-center justify-between gap-3">
                  <span className="font-display font-bold">Colour-vision palette</span>
                  <button
                    type="button"
                    onClick={toggleColorblind}
                    aria-pressed={colorblind}
                    aria-label={colorblind ? "Turn colour-vision palette off" : "Turn colour-vision palette on"}
                    className={`min-h-11 min-w-[5.5rem] rounded-full px-4 py-1.5 text-sm font-bold active:scale-95 ${
                      colorblind
                        ? "sf-primary"
                        : "sf-chip"
                    }`}
                  >
                    {colorblind ? "On" : "Off"}
                  </button>
                </div>
                <p className="text-left text-xs leading-relaxed text-[var(--dim)]">
                  Shapes already differ (stars, triangles, glyphs); this also
                  separates the colours by lightness.
                </p>
              </div>
              <p className="w-full max-w-sm text-center text-sm leading-relaxed text-[var(--dim)]">
                Mouse, touch-drag (the orb floats above your finger), or WASD / arrows.
                Space pauses, P pauses, M mutes effects, N toggles music.
              </p>
              <button
                type="button"
                data-autofocus="true"
                onClick={() => setOverlay(null)}
                className="sf-primary min-h-11 w-full max-w-sm rounded-full px-6 py-2.5 font-display font-bold active:scale-95"
              >
                Back
              </button>
            </Panel>
          )}

          {!overlay && phase === "ready" && (
            <Panel label="Starfall menu">
              <div className="flex w-full max-w-sm items-center justify-center gap-3">
                <p
                  className="sf-medallion flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[28px] leading-none sm:h-14 sm:w-14 sm:text-[36px]"
                  aria-hidden="true"
                >
                  ★
                </p>
                <h1 className="font-display text-[34px] leading-none font-bold tracking-tight sm:text-5xl">
                  Starfall
                </h1>
              </div>
              <p className="sf-hide-short hidden w-full max-w-sm text-center text-[15px] leading-relaxed text-[var(--dim)] sm:block">
                Catch the falling stars, dodge the rose shards, and keep your
                streak alive as the sky speeds up.
              </p>
              <DifficultyPicker value={difficultyId} onChange={selectDifficulty} />
              <p className="sf-hide-short hidden w-full max-w-sm text-center text-sm leading-relaxed text-[var(--dim)] sm:block">
                {difficulty.tagline}
                {difficulty.scoreMultiplier > 1
                  ? ` Every catch pays ${difficulty.scoreMultiplier}× points.`
                  : ""}
              </p>
              <button
                type="button"
                data-autofocus="true"
                disabled={starting}
                onClick={() => void startGame()}
                className="sf-primary min-h-12 w-full max-w-sm rounded-full px-6 py-3 font-display text-lg font-bold active:scale-95 disabled:opacity-60 sm:min-h-14 sm:text-xl"
              >
                {starting ? "Starting…" : `▶ Play ${difficulty.label}`}
              </button>
              {startError && (
                <p role="alert" className="w-full max-w-sm text-center text-sm leading-relaxed text-[var(--rose)]">
                  {startError}
                </p>
              )}
              {pendingSave && (
                <div className="sf-card w-full max-w-sm rounded-2xl px-4 py-3.5 text-center">
                  <p className="text-sm leading-relaxed font-semibold tabular-nums">
                    An earlier run ({pendingSave.payload.score.toLocaleString()} pts)
                    hasn't saved yet.
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={retryPendingSave}
                      disabled={record.isPending}
                      className="sf-primary min-h-11 min-w-44 flex-1 rounded-full px-5 py-2 text-sm font-bold active:scale-95 disabled:opacity-60"
                    >
                      {record.isPending ? "Saving…" : "Retry save"}
                    </button>
                    <button
                      type="button"
                      onClick={discardPendingSave}
                      className="sf-chip min-h-11 flex-1 rounded-full px-5 py-2 text-sm font-semibold active:scale-95"
                    >
                      Discard
                    </button>
                  </div>
                </div>
              )}
              <p className="sf-chip sf-hide-short hidden min-h-9 w-full max-w-sm items-center justify-center gap-1.5 rounded-full px-3.5 py-1.5 text-center text-sm font-semibold tabular-nums sm:flex">
                <span aria-hidden="true" className="leading-none text-[var(--gold)]">★</span>
                {bestInMode > 0
                  ? `${difficulty.label} best: ${bestInMode.toLocaleString()}`
                  : bestOverall > 0
                    ? `Best overall: ${bestOverall.toLocaleString()}`
                    : "Your first score goes on the board."}
              </p>
              <div className="sf-daily-card w-full max-w-sm rounded-3xl px-4 py-3 text-center sm:px-5 sm:py-4">
                <p className="sf-eyebrow flex items-center justify-center gap-1.5 text-[var(--cyan)]">
                  <span aria-hidden="true" className="text-sm leading-none">☀</span>
                  <span>
                    Daily challenge
                    {daily.data ? ` · ${daily.data.date}` : ""}
                  </span>
                </p>
                {daily.data ? (
                  <>
                    <p className="mt-1.5 font-display text-xl leading-tight font-bold sm:text-[22px]">
                      {daily.data.condition.name}
                    </p>
                    <p className="sf-hide-short mt-0.5 hidden text-sm leading-snug text-[var(--dim)] sm:block">
                      {daily.data.condition.tagline}
                    </p>
                    <p className="sf-hide-short mt-2 text-[11px] leading-relaxed text-[var(--dim)] tabular-nums sm:text-xs">
                      {daily.data.bestToday != null
                        ? `Today's best ${daily.data.bestToday.toLocaleString()} · ${daily.data.attemptsToday} ${
                            daily.data.attemptsToday === 1 ? "attempt" : "attempts"
                          } started`
                        : daily.data.attemptsToday > 0
                          ? `${daily.data.attemptsToday} attempt started, none finished`
                          : "Not played yet today"}
                      {daily.data.rankedAvailable
                        ? " · first attempt ranks"
                        : daily.data.rankedScoreToday != null
                          ? ` · ranked score ${daily.data.rankedScoreToday.toLocaleString()}`
                          : " · ranked attempt used"}
                      {daily.data.currentStreak > 0
                        ? ` · ${daily.data.currentStreak}-day streak`
                        : ""}
                      {" · resets midnight (Asia/Colombo)"}
                    </p>
                  </>
                ) : (
                  <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                    Same seeded sky for everyone, every day.
                  </p>
                )}
                <button
                  type="button"
                  disabled={starting}
                  onClick={() => void startDaily()}
                  className="sf-cyan mt-2.5 min-h-11 w-full rounded-full px-6 py-2.5 font-display text-base font-bold active:scale-95 disabled:opacity-60 sm:mt-3 sm:min-h-12"
                >
                  {starting ? "Starting…" : "Play daily"}
                </button>
              </div>
              <div className="grid w-full max-w-sm grid-cols-[0.95fr_1.4fr_0.95fr] gap-2">
                <button
                  type="button"
                  onClick={() => openOverlay("scores", "leaderboard")}
                  className="sf-ghost min-h-11 min-w-0 rounded-full px-1.5 py-2 text-xs font-semibold whitespace-nowrap tabular-nums active:scale-95 sm:text-[13px]"
                >
                  Leaderboard
                </button>
                <button
                  type="button"
                  onClick={() => openOverlay("achievements")}
                  aria-label={
                    achievements.data
                      ? `Achievements, ${achievements.data.unlockedCount} of ${achievements.data.total} unlocked`
                      : "Achievements"
                  }
                  className="sf-ghost min-h-11 min-w-0 rounded-full px-1.5 py-2 text-xs font-semibold whitespace-nowrap tabular-nums active:scale-95 sm:text-[13px]"
                >
                  <span aria-hidden="true" className="leading-none text-[var(--gold)]">
                    ★
                  </span>
                  <span className="hidden sm:inline">Achievements · </span>
                  {achievements.data
                    ? `${achievements.data.unlockedCount}/${achievements.data.total}`
                    : "Achievements"}
                </button>
                <button
                  type="button"
                  onClick={() => openOverlay("help")}
                  className="sf-ghost min-h-11 min-w-0 rounded-full px-1.5 py-2 text-xs font-semibold whitespace-nowrap tabular-nums active:scale-95 sm:text-[13px]"
                >
                  How to play
                </button>
              </div>
            </Panel>
          )}

          {!overlay && phase === "paused" && (
            <Panel label="Paused">
              <p className="sf-glass flex h-16 w-16 items-center justify-center rounded-full pb-0.5 text-2xl leading-none tracking-[0.08em]" aria-hidden="true">❚❚</p>
              <h2 className="w-full max-w-sm text-center font-display text-3xl leading-tight font-bold">Paused</h2>
              <p className="sf-card w-full max-w-sm rounded-2xl px-4 py-3 text-center leading-relaxed font-medium text-[var(--dim)] tabular-nums">
                {runMode === "daily" ? `Daily · ${dailyConditionName}` : difficulty.label}{" "}
                · Score {hud.score.toLocaleString()} · Level{" "}
                {hud.level} · {formatTime(hud.elapsed)} · {hud.lives}{" "}
                {hud.lives === 1 ? "heart" : "hearts"}
              </p>
              <button
                type="button"
                data-autofocus="true"
                onClick={resumeGame}
                className="sf-primary min-h-12 w-full max-w-sm rounded-full px-8 py-3.5 font-display text-lg font-bold active:scale-95 sm:min-h-14"
              >
                ▶ Keep playing
              </button>
              {confirmAbandon ? (
                <div className="flex w-full max-w-sm flex-col items-center gap-3">
                  <p className="w-full text-center text-sm leading-relaxed text-[var(--dim)]">
                    Abandon this run? It won't be saved
                    {runMode === "daily"
                      ? ", and today's attempt still counts as started"
                      : ""}
                    .
                  </p>
                  <div className="flex w-full gap-2">
                    <button
                      type="button"
                      disabled={starting}
                      onClick={() => {
                        setConfirmAbandon(null);
                        if (confirmAbandon === "restart") restartCurrentMode();
                        else goToMenu();
                      }}
                      className="sf-danger min-h-11 flex-1 rounded-full px-5 py-2 font-bold active:scale-95 disabled:opacity-60"
                    >
                      {confirmAbandon === "restart" ? "Yes, restart" : "Yes, abandon"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAbandon(null)}
                      className="sf-chip min-h-11 flex-1 rounded-full px-5 py-2 font-semibold active:scale-95"
                    >
                      Keep run
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex w-full max-w-sm gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmAbandon("restart")}
                    className="sf-chip min-h-11 flex-1 rounded-full px-5 py-2 font-semibold active:scale-95"
                  >
                    Restart
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmAbandon("menu")}
                    className="sf-chip min-h-11 flex-1 rounded-full px-5 py-2 font-semibold active:scale-95"
                  >
                    Menu
                  </button>
                </div>
              )}
            </Panel>
          )}

          {!overlay && phase === "over" && lastRun && (
            <Panel label="Game over">
              <div className="flex w-full max-w-sm items-center gap-3.5">
                <span
                  className="sf-medallion flex h-14 w-14 shrink-0 items-center justify-center rounded-full font-display text-3xl font-bold ring-4 ring-[var(--gold-fill)]/30 sm:h-16 sm:w-16 sm:text-4xl"
                  aria-label={`Grade ${lastRun.grade}`}
                >
                  {lastRun.grade}
                </span>
                <div className="min-w-0 flex-1 text-left">
                  <h2 className="font-display text-[28px] leading-tight font-bold">
                    The sky settles
                  </h2>
                  <p className="mt-0.5 text-sm leading-snug text-[var(--dim)] tabular-nums">
                    {lastRun.attemptedDaily
                      ? `Daily · ${lastRun.conditionName ?? ""} · ${lastRun.challengeDate ?? ""}`
                      : DIFFICULTIES[lastRun.difficulty].label}{" "}
                    · level {lastRun.level} · {formatTime(lastRun.seconds)} aloft
                  </p>
                </div>
              </div>
              {lastRun.isNewBest && !lastRun.attemptedDaily && (
                <span className="sf-medallion sf-badge">
                  New {DIFFICULTIES[lastRun.difficulty].label} best!
                </span>
              )}
              {lastRun.isFirstRun && !lastRun.isNewBest && !lastRun.attemptedDaily && (
                <span className="sf-chip sf-badge">
                  First {DIFFICULTIES[lastRun.difficulty].label} score on the board
                </span>
              )}
              {lastRun.attemptedDaily && (
                <span className="sf-chip sf-badge">
                  {lastRun.rankedDaily
                    ? "Ranked daily attempt"
                    : `Practice attempt ${lastRun.attemptNumber} — first attempt ranks`}
                </span>
              )}
              {lastRun.isDailyBest && (
                <span className="sf-cyan sf-badge">
                  New daily best!
                </span>
              )}
              {lastRun.attemptedDaily && lastRun.dailyCredited === false && (
                <span className="sf-chip sf-badge">
                  Daily attempt expired — not credited
                </span>
              )}
              {(lastRun.leaderboardRank !== null || lastRun.dailyRank !== null) && (
                <p className="w-full max-w-sm text-center text-sm leading-relaxed text-[var(--dim)] tabular-nums">
                  {[
                    lastRun.dailyRank !== null
                      ? `Daily rank #${lastRun.dailyRank}`
                      : null,
                    lastRun.leaderboardRank !== null
                      ? `Leaderboard rank #${lastRun.leaderboardRank}`
                      : null,
                    lastRun.dailyBest !== null
                      ? `today's daily best ${lastRun.dailyBest.toLocaleString()}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              <p className="sf-eyebrow -mb-1 text-center text-[var(--dim)]">Final score</p>
              <p className="font-display text-5xl leading-none font-bold tabular-nums sm:text-6xl">
                {lastRun.score.toLocaleString()}
              </p>
              <div className="grid w-full max-w-sm grid-cols-4 gap-2 text-center">
                <Stat label="Caught" value={String(lastRun.caught)} />
                <Stat label="Comets" value={String(lastRun.comets)} />
                <Stat label="Accuracy" value={`${lastRun.accuracy}%`} />
                <Stat label="Best streak" value={String(lastRun.bestCombo)} />
                <Stat label="Missed" value={String(lastRun.missed)} />
                <Stat label="Shards hit" value={String(lastRun.shardsHit)} />
                <Stat label="Power-ups" value={String(lastRun.powerups)} />
                <Stat label="Level" value={String(lastRun.level)} />
              </div>
              {lastRun.newAchievements && lastRun.newAchievements.length > 0 && (
                <div className="sf-gold-card starfall-panel w-full max-w-sm rounded-3xl px-4 py-4 sm:px-5">
                  <p className="flex items-center justify-center gap-1.5 text-center font-display text-base leading-snug font-bold text-[var(--gold)]">
                    <span aria-hidden="true" className="leading-none">★</span>
                    {lastRun.newAchievements.every((a) =>
                      lastRun.toastedMidRun.includes(a.id),
                    )
                      ? lastRun.newAchievements.length === 1
                        ? "Achievement unlocked during the run"
                        : `${lastRun.newAchievements.length} achievements unlocked during the run`
                      : lastRun.newAchievements.length === 1
                        ? "Achievement unlocked!"
                        : `${lastRun.newAchievements.length} achievements unlocked!`}
                  </p>
                  <ul className="mt-3 space-y-2.5">
                    {lastRun.newAchievements.map((a) => (
                      <li key={a.id} className="flex items-center gap-3 text-left">
                        <span
                          aria-hidden="true"
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 text-base leading-none font-bold"
                          style={{
                            borderColor: TIER_COLOR[a.tier],
                            color: TIER_COLOR[a.tier],
                          }}
                        >
                          {a.glyph}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-baseline gap-x-2 text-sm leading-tight font-bold">
                            {a.name}
                            <span className="text-[10px] font-bold tracking-wide uppercase" style={{ color: TIER_COLOR[a.tier] }}>
                              {a.tier}
                            </span>
                          </span>
                          <span className="mt-0.5 block text-xs leading-snug text-[var(--dim)] tabular-nums">
                            {a.description}
                            {a.unlockPrecision === "exact" &&
                            a.unlockedElapsedMs !== null
                              ? ` · crossed at ${formatTime(a.unlockedElapsedMs / 1000)}`
                              : ""}
                            {lastRun.toastedMidRun.includes(a.id)
                              ? " · toasted mid-run"
                              : ""}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    onClick={() => openOverlay("achievements")}
                    className="sf-link mt-2 min-h-11 w-full text-sm font-semibold"
                  >
                    View all achievements
                  </button>
                </div>
              )}
              {saveError && (
                <div className="flex w-full max-w-sm flex-col items-center gap-2">
                  <p role="alert" className="w-full text-center text-sm leading-relaxed text-[var(--rose)]">
                    {saveError}
                  </p>
                  {pendingSave && (
                    <button
                      type="button"
                      onClick={retryPendingSave}
                      disabled={record.isPending}
                      className="sf-primary min-h-11 min-w-44 flex-1 rounded-full px-5 py-2 text-sm font-bold active:scale-95 disabled:opacity-60"
                    >
                      {record.isPending ? "Saving…" : "Retry save"}
                    </button>
                  )}
                </div>
              )}
              <DifficultyPicker value={difficultyId} onChange={selectDifficulty} />
              <div className="flex w-full max-w-sm gap-2">
                <button
                  type="button"
                  data-autofocus="true"
                  disabled={starting}
                  onClick={() => void startGame()}
                  className="sf-primary min-h-12 min-w-0 flex-[1.3] rounded-full px-4 py-3 font-display text-lg font-bold whitespace-nowrap active:scale-95 disabled:opacity-60"
                >
                  ▶ Play again
                </button>
                {lastRun.attemptedDaily && (
                  <button
                    type="button"
                    disabled={starting}
                    onClick={() => void startDaily()}
                    className="sf-cyan min-h-12 min-w-0 flex-1 rounded-full px-3 py-3 font-display font-bold whitespace-nowrap active:scale-95 disabled:opacity-60"
                  >
                    {starting ? "Starting…" : "Retry daily"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={goToMenu}
                  className="sf-chip min-h-12 min-w-0 flex-[0.8] rounded-full px-3 py-3 font-semibold whitespace-nowrap active:scale-95"
                >
                  Menu
                </button>
              </div>
            </Panel>
          )}
        </div>
      </OneScreen.Fill>

      {/* Controls */}
      <footer className="px-3 pt-2 pb-3 sm:px-4 sm:pt-3 sm:pb-4">
        <div className="sf-dock flex flex-wrap items-stretch gap-1.5 rounded-[1.75rem] p-1.5 sm:p-2 [&_button]:min-h-11 [&_button]:whitespace-nowrap">
        {phase === "playing" ? (
          <button
            type="button"
            onClick={pauseGame}
            className="sf-ghost rounded-full py-2.5 font-display text-[15px] font-bold active:scale-95"
          >
            ❚❚ Pause
          </button>
        ) : phase === "paused" ? (
          <button
            type="button"
            onClick={resumeGame}
            className="sf-primary rounded-full py-2.5 font-display text-[15px] font-bold active:scale-95"
          >
            ▶ Resume
          </button>
        ) : phase === "countdown" ? (
          <button
            type="button"
            onClick={goToMenu}
            className="sf-ghost rounded-full py-2.5 font-display text-[15px] font-bold active:scale-95"
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            disabled={starting}
            onClick={() => void startGame()}
            className="sf-primary rounded-full py-2.5 font-display text-[15px] font-bold active:scale-95 disabled:opacity-60"
          >
            {starting ? "Starting…" : phase === "over" ? "▶ Play again" : "▶ Play"}
          </button>
        )}
        <button
          type="button"
          onClick={() => (overlay === "scores" ? setOverlay(null) : openOverlay("scores"))}
          aria-pressed={overlay === "scores"}
          className="sf-ghost rounded-full py-2.5 text-sm font-semibold active:scale-95"
        >
          Scores
        </button>
        <button
          type="button"
          onClick={() =>
            overlay === "achievements" ? setOverlay(null) : openOverlay("achievements")
          }
          aria-pressed={overlay === "achievements"}
          aria-label={
            achievements.data
              ? `Achievements, ${achievements.data.unlockedCount} of ${achievements.data.total} unlocked`
              : "Achievements"
          }
          className="sf-ghost rounded-full py-2.5 text-sm font-semibold tabular-nums active:scale-95"
        >
          <span aria-hidden="true" className="leading-none text-[var(--gold)]">
            ★
          </span>
          {achievements.data
            ? `${achievements.data.unlockedCount}/${achievements.data.total}`
            : "…"}
        </button>
        <button
          type="button"
          onClick={() =>
            overlay === "scores" && scoresTab === "daily"
              ? setOverlay(null)
              : openOverlay("scores", "daily")
          }
          aria-pressed={overlay === "scores" && scoresTab === "daily"}
          aria-label="Daily challenge"
          className="sf-ghost rounded-full py-2.5 text-sm font-semibold active:scale-95"
        >
          <span aria-hidden="true" className="leading-none text-[var(--cyan)]">
            ☀
          </span>
          Daily
        </button>
        <button
          type="button"
          onClick={toggleMusic}
          aria-pressed={musicOn}
          aria-label={musicOn ? "Turn music off" : "Turn music on"}
          className="sf-ghost rounded-full py-2.5 text-sm font-semibold active:scale-95"
        >
          {musicOn ? "♫ On" : "♫ Off"}
        </button>
        <button
          type="button"
          onClick={() => (overlay === "help" ? setOverlay(null) : openOverlay("help"))}
          aria-pressed={overlay === "help"}
          aria-label="How to play"
          className="sf-ghost rounded-full py-2.5 text-sm font-semibold active:scale-95"
        >
          ?
        </button>
        <button
          type="button"
          onClick={toggleSound}
          aria-pressed={soundOn}
          aria-label={soundOn ? "Turn sound effects off" : "Turn sound effects on"}
          className="sf-ghost rounded-full py-2.5 text-sm font-semibold active:scale-95"
        >
          {soundOn ? "♪ SFX" : "♪ Off"}
        </button>
        </div>
      </footer>
    </OneScreen>
  );
}

function Panel({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="absolute inset-0 overflow-y-auto bg-[rgba(8,11,38,0.38)] backdrop-blur-[3px] [scrollbar-gutter:stable]">
      <div className="flex min-h-full justify-center px-3 py-3 sm:px-4">
        <div
          role="dialog"
          aria-label={label}
          className="sf-panel starfall-panel my-auto flex w-full max-w-md flex-col items-center gap-2.5 rounded-[1.75rem] px-4 py-3.5 sm:gap-3 sm:px-5 sm:py-5"
        >
          {children}
        </div>
      </div>
    </div>
  );
}

function DifficultyPicker({
  value,
  onChange,
}: {
  value: DifficultyId;
  onChange: (id: DifficultyId) => void;
}) {
  return (
    <div
      className="flex w-full max-w-sm rounded-full bg-[var(--inset)] p-1 shadow-inner"
      role="radiogroup"
      aria-label="Difficulty"
    >
      {DIFFICULTY_LIST.map((d) => (
        <button
          key={d.id}
          type="button"
          role="radio"
          aria-checked={value === d.id}
          aria-label={d.label}
          onClick={() => onChange(d.id)}
          className={`flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 py-1 sm:py-1.5 font-display text-[15px] leading-tight font-bold active:scale-95 ${
            value === d.id ? "sf-primary" : "text-[var(--dim)]"
          }`}
        >
          {d.label}
          <span
            aria-hidden="true"
            className={`flex h-4 items-center gap-1 text-[10px] leading-none font-semibold tracking-wide whitespace-nowrap ${
              value === d.id ? "opacity-85" : "text-[var(--dim)]"
            }`}
          >
            <span className="text-[8px] tracking-[0.12em]">
              {d.id === "calm" ? "♥♥♥♥♥" : "♥♥♥"}
            </span>
            <span>
              {d.id === "calm"
                ? "gentle"
                : d.id === "blitz"
                  ? "· ×2 pts"
                  : "intended"}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="sf-card flex min-h-[4rem] flex-col items-center justify-center gap-0.5 rounded-2xl px-1 py-2 sm:min-h-[4.25rem] sm:py-2.5">
      <p className="font-display text-xl leading-none font-bold tabular-nums">{value}</p>
      <p className="text-[9px] leading-tight font-semibold tracking-[0.08em] whitespace-nowrap text-[var(--dim)] uppercase [text-indent:0.08em] sm:text-[10px]">
        {label}
      </p>
    </div>
  );
}

function Legend() {
  const rows: { glyph: string; color: string; text: string }[] = [
    { glyph: "★", color: "var(--gold)", text: "Star · 10 pts — don't let it fall" },
    { glyph: "★", color: "var(--cyan)", text: "Comet · 25 pts, fast — missing is free" },
    { glyph: "▲", color: "var(--rose)", text: "Shard · dodge it or lose a heart" },
    { glyph: "⛨", color: "var(--cyan)", text: "Shield · blocks the next heart loss" },
    { glyph: "♥", color: "var(--rose)", text: "Heart · +1 heart (bonus pts when full)" },
    { glyph: "◷", color: "var(--violet)", text: "Slow-mo · the sky drifts for 6s" },
    { glyph: "∩", color: "var(--orange)", text: "Magnet · stars drift to you for 8s" },
  ];
  return (
    <ul className="grid w-full max-w-sm gap-1.5 text-left text-sm">
      {rows.map((row) => (
        <li key={row.text} className="sf-row flex min-h-12 items-center gap-3 rounded-xl px-3 py-2">
          <span
            aria-hidden="true"
            className="sf-glass flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-lg leading-none font-bold"
            style={{ color: row.color }}
          >
            {row.glyph}
          </span>
          <span className="min-w-0 flex-1 leading-snug tabular-nums">{row.text}</span>
        </li>
      ))}
    </ul>
  );
}

const TIER_COLOR: Record<Achievement["tier"], string> = {
  bronze: "var(--bronze)",
  silver: "var(--silver)",
  gold: "var(--gold)",
  platinum: "var(--platinum)",
};

const GRADE_LETTERS = ["D", "C", "B", "A", "S"] as const;

/** "750 / 1,500", "1:32 / 2:00", "85% / 90%", or "B / A" by format. */
function formatProgress(a: Achievement): string {
  switch (a.format) {
    case "time":
      return `${formatTime(a.current)} / ${formatTime(a.target)}`;
    case "percent":
      return `${a.current}% / ${a.target}%`;
    case "grade":
      return `${GRADE_LETTERS[a.current] ?? "D"} / ${GRADE_LETTERS[a.target] ?? "S"}`;
    default:
      return `${a.current.toLocaleString()} / ${a.target.toLocaleString()}`;
  }
}

type AchievementsFilter = "all" | "unlocked" | "locked";

function AchievementsPanel({
  data,
  isPending,
  error,
  onClose,
}: {
  data: ApiResponse<typeof api, "getAchievements"> | undefined;
  isPending: boolean;
  error: Error | null;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<AchievementsFilter>("all");
  const all = data?.achievements ?? [];
  const visible = all.filter(
    (a) => filter === "all" || (filter === "unlocked") === a.unlocked,
  );
  // Group by category, preserving the catalog's category order.
  const categories: { name: string; items: Achievement[] }[] = [];
  for (const a of visible) {
    const group = categories.find((c) => c.name === a.category);
    if (group) group.items.push(a);
    else categories.push({ name: a.category, items: [a] });
  }
  const overallPct =
    data && data.total > 0 ? Math.round((data.unlockedCount / data.total) * 100) : 0;

  return (
    <Panel label="Achievements">
      <h2 className="flex w-full max-w-sm items-center justify-center gap-2 text-center font-display text-[28px] leading-tight font-bold">
        <span aria-hidden="true" className="text-2xl leading-none text-[var(--gold)]">
          ★
        </span>
        Achievements
      </h2>
      {isPending ? (
        <p className="flex min-h-24 w-full max-w-sm items-center justify-center gap-2 text-center text-[var(--dim)]" role="status"><span aria-hidden="true" className="sf-loading-star text-xl leading-none">★</span> Loading…</p>
      ) : error ? (
        <p role="alert" className="sf-error flex min-h-16 w-full max-w-sm items-center justify-center rounded-2xl px-4 py-3 text-center text-sm leading-relaxed font-semibold text-[var(--rose)]">
          Couldn't load achievements. {error.message}
        </p>
      ) : data ? (
        <>
          <div className="w-full max-w-sm">
            <p className="text-center text-sm leading-relaxed font-medium text-[var(--dim)] tabular-nums">
              <span className="font-display text-lg font-bold text-[var(--text)]">{data.unlockedCount}</span> of {data.total} unlocked
              {data.unlockedCount === data.total
                ? " — the whole sky is yours."
                : data.unlockedCount === 0
                  ? " — finish a run to earn your first."
                  : ""}
            </p>
            <div
              className="mt-2 h-2.5 overflow-hidden rounded-full bg-[var(--inset)]"
              role="progressbar"
              aria-label={`${data.unlockedCount} of ${data.total} achievements unlocked`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={overallPct}
            >
              <div
                className="sf-progress h-full rounded-full transition-[width] duration-300"
                style={{ width: `${overallPct}%` }}
              />
            </div>
          </div>
          <div className="grid w-full max-w-sm grid-cols-3 gap-1.5" role="group" aria-label="Filter achievements">
            {(["all", "unlocked", "locked"] as AchievementsFilter[]).map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={`min-h-11 min-w-0 rounded-full px-1 py-2 text-[13px] font-semibold capitalize active:scale-95 sm:text-sm ${
                  filter === f
                    ? "sf-primary"
                    : "sf-chip"
                }`}
              >
                {f}
              </button>
            ))}
          </div>
          {categories.length > 0 ? (
            <div className="w-full max-w-sm space-y-5">
              {categories.map((group) => (
                <section key={group.name} aria-label={`${group.name} achievements`}>
                  <h3 className="mb-2 flex min-h-5 items-center justify-between gap-3 text-left text-xs font-bold tracking-[0.12em] text-[var(--dim)] uppercase">
                    {group.name}
                    <span className="min-w-10 text-right tracking-normal normal-case tabular-nums">{group.items.filter((i) => i.unlocked).length}/{group.items.length}</span>
                  </h3>
                  <ul className="space-y-1.5">
                    {group.items.map((a) => (
                      <AchievementRow key={a.id} achievement={a} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : (
            <p className="sf-empty flex min-h-20 w-full max-w-sm items-center justify-center rounded-2xl px-5 py-5 text-center text-sm leading-relaxed text-[var(--dim)]">
              {filter === "unlocked"
                ? "Nothing unlocked yet — your first finished run earns First Fall."
                : "Everything is unlocked. Nothing left in the sky."}
            </p>
          )}
        </>
      ) : null}
      <button
        type="button"
        data-autofocus="true"
        onClick={onClose}
        className="sf-primary min-h-11 w-full max-w-sm rounded-full px-6 py-2.5 font-display font-bold active:scale-95"
      >
        Back
      </button>
    </Panel>
  );
}

function AchievementRow({ achievement: a }: { achievement: Achievement }) {
  const pct = a.target > 0 ? Math.round((a.current / a.target) * 100) : 0;
  return (
    <li
      className={`flex min-h-[4.25rem] items-center gap-3 rounded-2xl px-3.5 py-3 text-left ${
        a.unlocked ? "sf-gold-card" : "sf-row opacity-80"
      }`}
    >
      <span
        aria-hidden="true"
        className={`sf-glass flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 text-xl leading-none font-bold ${
          a.unlocked ? "" : "opacity-50 grayscale"
        }`}
        style={{ borderColor: TIER_COLOR[a.tier], color: TIER_COLOR[a.tier] }}
      >
        {a.glyph}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-start justify-between gap-2">
          <span className="font-display text-[15px] leading-tight font-bold">
            {a.name}
          </span>
          <span
            className="shrink-0 pt-[3px] text-[10px] leading-none font-bold tracking-wide uppercase"
            style={{ color: TIER_COLOR[a.tier] }}
          >
            {a.tier}
          </span>
        </span>
        <span className="mt-0.5 block text-xs leading-snug text-[var(--dim)]">{a.description}</span>
        {a.unlocked ? (
          <span className="mt-1 block text-xs leading-snug font-semibold text-[var(--gold)] tabular-nums">
            Unlocked
            {a.unlockedAt
              ? a.unlockPrecision === "exact" && a.unlockedElapsedMs !== null
                ? ` · ${new Date(a.unlockedAt).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })} · at ${formatTime(a.unlockedElapsedMs / 1000)} into the run`
                : ` · earned in run saved ${new Date(a.unlockedAt).toLocaleDateString(
                    undefined,
                    { month: "short", day: "numeric", year: "numeric" },
                  )}`
              : ""}
          </span>
        ) : (
          <span className="mt-1.5 flex items-center gap-2.5">
            <span
              className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface)]"
              role="progressbar"
              aria-label={`${a.name} progress: ${formatProgress(a)}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
            >
              <span
                className="block h-full rounded-full"
                style={{ width: `${pct}%`, backgroundColor: TIER_COLOR[a.tier] }}
              />
            </span>
            <span className="min-w-[4.5rem] shrink-0 text-right text-xs font-semibold whitespace-nowrap text-[var(--dim)] tabular-nums">
              {formatProgress(a)}
            </span>
          </span>
        )}
      </span>
    </li>
  );
}

type LeaderboardData = ApiResponse<typeof api, "getLeaderboard">;
type DailyData = ApiResponse<typeof api, "getDailyChallenge">;
type BoardKey = "overall" | "calm" | "classic" | "blitz" | "daily";

const BOARD_LABELS: [BoardKey, string][] = [
  ["overall", "Overall"],
  ["calm", "Calm"],
  ["classic", "Classic"],
  ["blitz", "Blitz"],
  ["daily", "Daily"],
];

function LeaderboardEntries({
  entries,
}: {
  entries: LeaderboardData["overall"]["entries"];
}) {
  if (entries.length === 0) {
    return (
      <p className="sf-empty flex min-h-20 w-full max-w-sm items-center justify-center rounded-2xl px-5 py-5 text-center text-sm leading-relaxed text-[var(--dim)]">
        No runs on this board yet — finish a run and take the first place.
      </p>
    );
  }
  return (
    <ol className="w-full max-w-sm space-y-1.5">
      {entries.map((entry) => (
        <li
          key={entry.runId}
          className={`flex min-h-[3.75rem] items-center gap-3 rounded-xl px-3.5 py-2.5 ${
            entry.isYou ? "sf-row-you" : "sf-row"
          }`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-3">
            <span
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full font-display text-sm leading-none font-bold tabular-nums ${
                entry.rank === 1
                  ? "sf-medallion"
                  : entry.rank <= 3
                    ? "sf-cyan"
                    : "sf-chip"
              }`}
            >
              {entry.rank}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2 truncate text-sm leading-tight font-bold">
                {entry.playerName}
                {entry.mode === "daily" && (
                  <span className="shrink-0 text-[10px] leading-none font-bold tracking-wide text-[var(--cyan)] uppercase">
                    Daily
                  </span>
                )}
              </span>
              <span className="mt-0.5 block text-xs leading-snug text-[var(--dim)] tabular-nums">
                <span className="capitalize">{entry.difficulty}</span> · Lv{" "}
                {entry.levelReached} · streak {entry.bestCombo} · {entry.accuracy}% ·{" "}
                {formatTime(entry.durationSec)}
              </span>
            </span>
          </span>
          <span className="min-w-[3.25rem] shrink-0 text-right font-display text-lg leading-none font-bold tabular-nums">
            {entry.score.toLocaleString()}
          </span>
        </li>
      ))}
    </ol>
  );
}

function LeaderboardPanel({
  data,
  isPending,
  error,
}: {
  data: LeaderboardData | undefined;
  isPending: boolean;
  error: Error | null;
}) {
  const [board, setBoard] = useState<BoardKey>("overall");
  if (isPending) return <p className="flex min-h-24 w-full max-w-sm items-center justify-center gap-2 text-center text-[var(--dim)]" role="status"><span aria-hidden="true" className="sf-loading-star text-xl leading-none">★</span> Loading…</p>;
  if (error) {
    return (
      <p role="alert" className="sf-error flex min-h-16 w-full max-w-sm items-center justify-center rounded-2xl px-4 py-3 text-center text-sm leading-relaxed font-semibold text-[var(--rose)]">
        Couldn't load the leaderboard. {error.message}
      </p>
    );
  }
  if (!data) return null;
  const current = data[board];
  return (
    <>
      <div className="grid w-full max-w-sm grid-cols-5 gap-1.5" role="group" aria-label="Leaderboard board">
        {BOARD_LABELS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={board === key}
            onClick={() => setBoard(key)}
            className={`min-h-11 min-w-0 rounded-full px-1 py-2 text-[13px] font-semibold active:scale-95 sm:text-sm ${
              board === key
                ? "sf-primary"
                : "sf-chip"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="sf-card w-full max-w-sm rounded-2xl px-4 py-3 text-center text-xs leading-relaxed text-[var(--dim)] tabular-nums">
        {board === "daily"
          ? `Today's ranked daily attempts (${data.date}, Asia/Colombo) — first started attempt per player, same seeded sky for everyone.`
          : board === "overall"
            ? "Each player's best standard-mode run on this site. Blitz pays double, so per-difficulty boards are the fair fight. Daily runs rank on the Daily board only."
            : `Each player's best standard ${board} run on this site.`}{" "}
        Ties break by streak, accuracy, then shorter run.
      </p>
      <LeaderboardEntries entries={current.entries} />
      {current.yourRank !== null && current.yourBest !== null && (
        <p className="sf-chip sf-badge">
          Your best: {current.yourBest.toLocaleString()} · rank #{current.yourRank}
        </p>
      )}
    </>
  );
}

function DailyPanel({
  data,
  isPending,
  error,
  leaderboard,
  onPlayDaily,
}: {
  data: DailyData | undefined;
  isPending: boolean;
  error: Error | null;
  leaderboard: LeaderboardData | undefined;
  onPlayDaily: () => void;
}) {
  if (isPending) return <p className="flex min-h-24 w-full max-w-sm items-center justify-center gap-2 text-center text-[var(--dim)]" role="status"><span aria-hidden="true" className="sf-loading-star text-xl leading-none">★</span> Loading…</p>;
  if (error) {
    return (
      <p role="alert" className="sf-error flex min-h-16 w-full max-w-sm items-center justify-center rounded-2xl px-4 py-3 text-center text-sm leading-relaxed font-semibold text-[var(--rose)]">
        Couldn't load today's challenge. {error.message}
      </p>
    );
  }
  if (!data) return null;
  const resetMs = new Date(data.resetsAt).getTime() - Date.now();
  const resetHours = Math.max(0, Math.floor(resetMs / 3600000));
  const resetMinutes = Math.max(0, Math.floor((resetMs % 3600000) / 60000));
  const conditionName = (id: string | null) =>
    DAILY_CONDITIONS.find((c) => c.id === id)?.name ?? "Daily";
  return (
    <>
      <div className="sf-daily-card w-full max-w-sm rounded-3xl px-4 py-4 text-center sm:px-5">
        <p className="sf-eyebrow flex items-center justify-center gap-1.5 text-[var(--cyan)]">
          <span aria-hidden="true" className="text-sm leading-none">☀</span>
          <span className="tabular-nums">{data.date} · Asia/Colombo</span>
        </p>
        <p className="mt-1.5 font-display text-[28px] leading-tight font-bold">
          {data.condition.name}
        </p>
        <p className="mt-0.5 text-sm leading-snug text-[var(--dim)]">{data.condition.tagline}</p>
        <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)] tabular-nums sm:text-xs">
          Classic sky, seeded schedule — the same sequence for everyone
          today. Your first started attempt ranks; later attempts are
          practice. Resets in {resetHours}h {resetMinutes}m at midnight
          (Asia/Colombo).
        </p>
        <div className="mt-3.5 grid grid-cols-4 gap-2 text-center">
          <Stat
            label="Best"
            value={data.bestToday !== null ? data.bestToday.toLocaleString() : "—"}
          />
          <Stat label="Started" value={String(data.attemptsToday)} />
          <Stat label="Streak" value={`${data.currentStreak}d`} />
          <Stat label="Longest" value={`${data.longestStreak}d`} />
        </div>
        <button
          type="button"
          onClick={onPlayDaily}
          className="sf-cyan mt-3.5 min-h-12 w-full rounded-full px-8 py-3 font-display text-base font-bold active:scale-95"
        >
          Play today's daily
        </button>
        <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)] tabular-nums sm:text-xs">
          {data.rankedAvailable
            ? "Your next attempt is today's ranked attempt — make it count."
            : data.rankedScoreToday !== null
              ? `Ranked score ${data.rankedScoreToday.toLocaleString()} · further attempts are practice (personal best still tracked).`
              : "Ranked attempt started but not finished; further attempts are practice."}{" "}
          Finish a run to keep the streak.
        </p>
      </div>

      {leaderboard && leaderboard.daily.entries.length > 0 && (
        <div className="w-full max-w-sm">
          <h3 className="mb-2 flex min-h-5 items-center text-left text-xs font-bold tracking-[0.12em] text-[var(--dim)] uppercase">
            Today's daily leaderboard
          </h3>
          <LeaderboardEntries entries={leaderboard.daily.entries.slice(0, 5)} />
          {leaderboard.daily.yourRank !== null && (
            <p className="mt-2 text-center text-sm font-semibold tabular-nums">
              Your daily rank: #{leaderboard.daily.yourRank}
            </p>
          )}
        </div>
      )}

      {data.history.length > 0 && (
        <div className="w-full max-w-sm">
          <h3 className="mb-2 flex min-h-5 items-center text-left text-xs font-bold tracking-[0.12em] text-[var(--dim)] uppercase">
            Your daily history · {data.totalDailyDays}{" "}
            {data.totalDailyDays === 1 ? "day" : "days"} played
          </h3>
          <ul className="space-y-1.5">
            {data.history.map((day) => (
              <li
                key={day.date}
                className="sf-row flex min-h-14 items-center gap-3 rounded-xl px-3.5 py-2.5"
              >
                <span className="min-w-0 flex-1 text-sm font-semibold tabular-nums">
                  {day.date}
                  <span className="mt-0.5 block text-xs leading-snug font-normal text-[var(--dim)] tabular-nums">
                    {conditionName(day.conditionId)} · {day.attempts}{" "}
                    {day.attempts === 1 ? "attempt" : "attempts"}
                  </span>
                </span>
                <span className="min-w-[3rem] shrink-0 text-right font-display text-lg leading-none font-bold tabular-nums">
                  {day.best.toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
