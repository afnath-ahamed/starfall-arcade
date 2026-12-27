// API smoke test for a running Starfall Worker (local `wrangler dev`
// or the deployed site). Usage:
//   npm run smoke                      # http://127.0.0.1:8787
//   STARFALL_URL=https://starfall.<you>.workers.dev npm run smoke
//
// It plays two short, physically feasible runs as a fresh anonymous
// player (waiting out the real run duration, as the server's
// wall-clock validation requires), checks idempotent retry and
// replay/forgery rejection, the daily ranked attempt, leaderboard,
// achievements, and display-name saving. Exits non-zero on failure.

const base = (process.env.STARFALL_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const playerId = crypto.randomUUID();
let playerName = "Smoke Tester";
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
      "x-starfall-player-name": encodeURIComponent(playerName),
    },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runPayload(session, overrides = {}) {
  return {
    runToken: session.runToken,
    idempotencyKey: crypto.randomUUID(),
    score: 30,
    starsCaught: 3,
    bestCombo: 3,
    durationSec: 5,
    difficulty: session.difficulty,
    levelReached: 1,
    cometsCaught: 0,
    starsMissed: 3,
    shardsHit: 0,
    powerupsCollected: 0,
    heartsLost: 3,
    shieldBlocks: 0,
    invulnerableBlocks: 0,
    heartsGained: 0,
    fullHeartBonuses: 0,
    mode: session.mode,
    challengeDate: session.challengeDate,
    conditionId: session.conditionId,
    unlockEvents: [],
    ...overrides,
  };
}

console.log(`Starfall smoke test against ${base} as player ${playerId}\n`);

const health = await fetch(`${base}/api/health`).then((r) => r.json());
check("health endpoint", health.ok === true);

const home = await fetch(`${base}/`).then((r) => r.text());
check("game page serves", home.includes("Starfall"));

const scores0 = await api("getScores", { filter: "all", limit: 15, offset: 0 });
check("fresh player has no games", scores0.body.gamesPlayed === 0);

const ach0 = await api("getAchievements");
check("achievements catalog loads", ach0.body.total === 35, `${ach0.body.total} achievements`);

const daily0 = await api("getDailyChallenge");
check(
  "daily challenge loads",
  typeof daily0.body.date === "string" && daily0.body.rankedAvailable === true,
  `${daily0.body.date} · ${daily0.body.condition?.name}`,
);

// Forged run: a token the server never issued must be rejected.
const forged = await api("recordScore", {
  ...runPayload({
    runToken: "f".repeat(64),
    difficulty: "classic",
    mode: "standard",
    challengeDate: null,
    conditionId: null,
  }),
});
check("forged run rejected", forged.status === 400, forged.body.error);

// Real standard run (5s of play, waited out for real).
const session = (await api("startRun", { mode: "standard", difficulty: "classic" })).body;
check("run session issued", typeof session.runToken === "string" && session.runToken.length === 64);
await sleep(7_000);
const payload = runPayload(session);
const saved = await api("recordScore", payload);
check("standard run saved", saved.status === 200 && saved.body.score === undefined && saved.body.id > 0,
  JSON.stringify(saved.body).slice(0, 160));
check("leaderboard rank returned", saved.body.leaderboardRank >= 1, `rank #${saved.body.leaderboardRank}`);

// Idempotent retry returns the original result; a changed payload
// under the same consumed session is a replay and is rejected.
const retry = await api("recordScore", payload);
check("idempotent retry", retry.status === 200 && retry.body.duplicate === true && retry.body.id === saved.body.id);
const replay = await api("recordScore", { ...payload, score: 40, starsCaught: 4, bestCombo: 4 });
check("replay with different payload rejected", replay.status === 400, replay.body.error);

// Impossible run under a fresh session (score far beyond feasible).
const session2 = (await api("startRun", { mode: "standard", difficulty: "classic" })).body;
await sleep(7_000);
const impossible = await api("recordScore", runPayload(session2, { score: 100_000 }));
check("impossible score rejected", impossible.status === 400, impossible.body.error);

// Daily: first started attempt is ranked.
const lives = 3 + (daily0.body.condition?.livesDelta ?? 0);
const dailySession = (await api("startRun", { mode: "daily", difficulty: "classic" })).body;
check("daily session ranked", dailySession.ranked === true && dailySession.attemptNumber === 1);
await sleep(11_000);
const dailySaved = await api(
  "recordScore",
  runPayload(dailySession, {
    score: 20,
    starsCaught: 2,
    bestCombo: 2,
    durationSec: 10,
    starsMissed: lives,
    heartsLost: lives,
  }),
);
check("daily run saved + ranked", dailySaved.status === 200 && dailySaved.body.dailyRank >= 1,
  JSON.stringify(dailySaved.body).slice(0, 160));

const daily1 = await api("getDailyChallenge");
check("daily attempts counted", daily1.body.attemptsToday === 1 && daily1.body.rankedAvailable === false);

const board = await api("getLeaderboard");
const mine = board.body.overall?.entries?.find((e) => e.isYou);
check("leaderboard shows your run", Boolean(mine) && board.body.overall.yourBest === 30);
check("daily board shows ranked run", board.body.daily?.yourBest === 20);

const ach1 = await api("getAchievements");
check("achievements evaluated", ach1.body.unlockedCount >= 1, `${ach1.body.unlockedCount} unlocked`);

// Display name round-trip.
playerName = "Smoke Renamed";
const renamed = await api("setDisplayName", { name: playerName });
check("display name saved", renamed.body.name === playerName);

const scores1 = await api("getScores", { filter: "all", limit: 15, offset: 0 });
check("two games recorded", scores1.body.gamesPlayed === 2 && scores1.body.best === 30);

console.log(failures === 0 ? "\nAll smoke checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
