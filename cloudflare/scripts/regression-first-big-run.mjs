// Regression test: a first big run unlocking 20 achievements at once.
//
// Bug (2026-12-28, live site): recordScore inserted every newly
// unlocked achievement in ONE statement. D1 caps bound variables at
// 100 per statement and each achievement row binds 7, so 15+
// simultaneous unlocks failed with "D1_ERROR: too many SQL variables"
// and the whole save rolled back. Local SQLite allows far more
// variables, so the small runs in smoke.mjs never hit it. The fix
// chunks multi-row inserts to <=90 bound variables per statement
// (chunkByVariableBudget in src/server/actions.ts).
//
// This plays the exact run from the bug report (Classic, 4,230 pts,
// level 7, 2:03, 140 caught, 22 comets, 1 missed, 4 shards hit,
// 6 power-ups, 32 streak -> 20 achievements, with exact unlock
// moments) against a LOCAL Worker + D1, then checks the save,
// idempotent retry, replay rejection, achievement persistence, the
// retroactive-sync insert path, and stats reconciliation.
//
// Local only: it backdates the run session in the local D1 database
// (via wrangler) so a 123s run is wall-clock feasible without
// waiting two minutes. Never point it at the deployed site.
//
// Usage:
//   npm run build && npx wrangler d1 migrations apply starfall-db --local
//   npx wrangler dev --local --port 8787   (in another terminal)
//   node scripts/regression-first-big-run.mjs

import { execSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const base = (process.env.STARFALL_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) {
  console.error(`Refusing to run against non-local URL: ${base}`);
  process.exit(2);
}
const cloudflareDir = dirname(dirname(fileURLToPath(import.meta.url)));
const playerId = crypto.randomUUID();
let failures = 0;

function check(label, condition, detail = "") {
  console.log(`${condition ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures += 1;
}

async function api(action, args = {}) {
  const res = await fetch(`${base}/api/${action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-starfall-player-id": playerId,
      "x-starfall-player-name": encodeURIComponent("Regression Player"),
    },
    body: JSON.stringify(args),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function localD1(sql) {
  return execSync(
    `npx wrangler d1 execute starfall-db --local --json --command ${JSON.stringify(sql)}`,
    { cwd: cloudflareDir, stdio: "pipe" },
  ).toString();
}

const session = (await api("startRun", { mode: "standard", difficulty: "classic" })).body;
check("run session issued", typeof session.runToken === "string");

// Backdate the session start (local test DB only) so the 123s run
// satisfies wall-clock validation immediately.
const startedAtMs = Date.now() - 130_000;
localD1(`update run_sessions set started_at = ${startedAtMs} where consumed_at is null`);

const liveIds = [
  "score-250", "score-750", "score-1500", "score-3000",
  "streak-10", "streak-20", "streak-32",
  "catch-25", "catch-60", "catch-120",
  "comet-5", "comet-15",
  "survive-60", "survive-120", "level-5", "powerup-5-run",
];
const endIds = ["accuracy-90", "grade-a", "grade-s", "first-game"];
const unlockEvents = [
  ...liveIds.map((id, i) => {
    const elapsedMs = 20_000 + i * 6_000;
    return {
      achievementId: id,
      elapsedMs,
      crossedAt: new Date(startedAtMs + 1800 + elapsedMs).toISOString(),
    };
  }),
  ...endIds.map((id) => ({
    achievementId: id,
    elapsedMs: 122_500,
    crossedAt: new Date(startedAtMs + 1800 + 122_500).toISOString(),
  })),
];

const payload = {
  runToken: session.runToken,
  idempotencyKey: crypto.randomUUID(),
  score: 4230,
  starsCaught: 140,
  bestCombo: 32,
  durationSec: 123,
  difficulty: "classic",
  levelReached: 7,
  cometsCaught: 22,
  starsMissed: 1,
  shardsHit: 4,
  powerupsCollected: 6,
  heartsLost: 5,
  shieldBlocks: 0,
  invulnerableBlocks: 0,
  heartsGained: 2,
  fullHeartBonuses: 0,
  mode: "standard",
  challengeDate: null,
  conditionId: null,
  unlockEvents,
};

const saved = await api("recordScore", payload);
check(
  "first big run saves (20 unlocks, was D1_ERROR)",
  saved.status === 200 && saved.body.id > 0,
  saved.status === 200 ? `run #${saved.body.id}` : JSON.stringify(saved.body),
);
check(
  "20 new achievements reported",
  saved.body.newAchievements?.length === 20,
  `${saved.body.newAchievements?.length} reported`,
);
check(
  "exact unlock moments kept",
  saved.body.newAchievements?.every((a) => a.unlockPrecision === "exact"),
);

const retry = await api("recordScore", payload);
check(
  "idempotent retry returns original result",
  retry.status === 200 && retry.body.duplicate === true && retry.body.id === saved.body.id,
);
const replay = await api("recordScore", { ...payload, score: 4240 });
check("replay with different payload rejected", replay.status === 400, replay.body.error);

const ach = await api("getAchievements");
check("achievements persisted", ach.body.unlockedCount === 20, `${ach.body.unlockedCount}/35`);

const scores = await api("getScores", { filter: "all", limit: 15, offset: 0 });
check(
  "run recorded once with best 4,230",
  scores.body.gamesPlayed === 1 && scores.body.best === 4230,
);

const verify = await api("verifyPlayerStats", { repair: false });
check("materialized stats reconcile", verify.body.matches === true);

// Retroactive-sync path: wipe the unlock rows (local DB only) and let
// getAchievements re-derive and re-insert all 20 -- the other
// multi-row insert that had the same unbounded statement.
localD1(`delete from achievements where player_key = 'player:${playerId}'`);
const resynced = await api("getAchievements");
check("retroactive sync re-unlocks 20", resynced.body.unlockedCount === 20);
const countOut = JSON.parse(
  localD1(
    `select count(*) as n from achievements where player_key = 'player:${playerId}'`,
  ),
);
const persisted = countOut[0]?.results?.[0]?.n;
check("retroactive sync persisted chunked insert", persisted === 20, `${persisted} rows in D1`);

console.log(failures === 0 ? "\nAll regression checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
