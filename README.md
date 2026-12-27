# Starfall

Starfall is a competitive-proof arcade game built as a Muse TypeScript
Space. Move the orb to catch falling golden stars and comets, dodge shards,
grab power-ups, build streaks, and survive as the sky speeds up level by
level.

## Play it live / deploy on Cloudflare (free)

The [`cloudflare/`](cloudflare/) folder is a complete public-web
version of Starfall — same game, daily challenge, leaderboards, and
achievements — that runs free on Cloudflare Workers + D1 (SQLite).
Deploying takes about ten minutes in the browser: create a D1
database named `starfall-db`, paste its Database ID into
`cloudflare/wrangler.toml`, connect this repo in Cloudflare Workers
Builds (root directory `cloudflare`), and you get a public
`*.workers.dev` link anyone can play. Full step-by-step
instructions: **[cloudflare/README.md](cloudflare/README.md)**.

## Features

- **Three difficulties** — Calm, Classic, and Blitz, each with its own
  lives, speed, and scoring.
- **Daily challenge** — a seeded sky with a rotating condition, the same
  for every player that day. Attempts are counted when a run starts, and
  the first started attempt of the day is the ranked one; later attempts
  are practice.
- **Leaderboards and records** — per-player bests per difficulty, a daily
  board, personal bests, recent runs with server-side filtering and
  pagination, and lifetime statistics.
- **35 achievements** — across scoring, streaks, accuracy, endurance,
  comets, power-ups, difficulties, and daily play, with progress tracking
  and exact unlock moments for runs that earn them.
- **Generative music and sound** — an in-browser Web Audio soundtrack and
  effects, with volume and mute controls.
- **Accessible, responsive UI** — phone-first layout, light (dawn) and
  dark (night) themes following the system setting, a colour-vision
  palette toggle, keyboard (WASD / arrows), mouse, and touch controls,
  visible focus rings, and reduced-motion support.

## Competitive integrity

Scores are not taken on trust. Every run is authorised and checked by the
server:

- **Server-issued run sessions.** Starting a run creates a single-use
  token bound to the verified player, mode, difficulty, and — for the
  daily — the challenge date, condition, and seed in force at start.
  Only the token's SHA-256 hash is stored.
- **Idempotent submission.** Retrying the same submission returns the
  original result instead of double-counting; a different submission
  reusing a consumed session is rejected as a replay.
- **Mathematical validation.** The server checks level against duration,
  wall-clock time against claimed duration, spawn ceilings, comet, shard,
  and power-up frequency (exact seeded-schedule counts for the daily),
  the feasible score range for the reported star/comet mix and streak
  breaks, and exact heart accounting.
- **Daily separation.** Daily runs never set Classic records or appear on
  the Classic board, and daily credit is bound to the session's start
  date, so a missed day cannot be backfilled.
- **Achievements** are evaluated server-side from validated runs and can
  never un-unlock.

Honest boundary: this proves a run was started by the player, in that
mode, on that day, submitted once, with a physically feasible summary.
It does not prove the inputs were human — that would require full
server-side input replay, which is not implemented.

## Tech stack

- **Client:** React + TypeScript, Tailwind CSS v4, canvas-rendered arena
  with fixed-timestep physics and swept collision.
- **Server:** typed server actions (the only client-to-server boundary),
  with player identity derived server-side from the verified viewer.
- **Data:** SQLite via Drizzle ORM; schema in `server/src/schema.ts`,
  migrations in `drizzle/`.
- **Tooling:** Bun; shared client/server game rules in
  `server/src/game-rules.ts` so both sides enforce identical constants.

## Project structure

```text
client/
  index.html            Entry page
  build.mjs             Client bundle (SDK-owned configuration)
  src/
    App.tsx             Game UI: menu, HUD, panels, overlays
    api.ts              Typed RPC client for server actions
    theme.css           Dawn/night design system
    game/
      config.ts         Difficulties, palettes, tuning
      logic.ts          Pure game logic helpers
      live-achievements.ts  In-run achievement tracking
      music.ts          Generative music and sound effects
server/
  src/
    actions.ts          Server actions: runs, scores, boards, daily
    achievements.ts     Achievement catalog and evaluation
    daily.ts            Daily challenge generation and schedule
    game-rules.ts       Shared rules enforced by client and server
    schema.ts           Database schema
    validation.ts       Run-summary mathematical validation
drizzle/                SQL migrations (0001–0007) and journal
space.json              Muse Space metadata (name, entry, runtime)
package.json            Dependencies and scripts
bun.lock                Locked dependency versions
cloudflare/             Public-web version: Cloudflare Workers + D1 (see its README)
```

## How it runs

Starfall runs inside **Muse** as a hosted TypeScript Space: Muse builds
the client, hosts the server actions, and provides the per-Space SQLite
database the migrations apply to. `space.json` declares the Space name,
entry point, and runtime.

Note that `@hatch/space-sdk` in the root `package.json` is provided by
the Muse runtime environment (it is referenced as a local file
dependency there), so the root snapshot is a faithful source record of
the Space. For a standalone deployable web app, use
[`cloudflare/`](cloudflare/) — it has no Muse dependency and runs on
Cloudflare Workers + D1.

## Data

This repository contains **source code only**. Scores, achievements,
player statistics, run sessions, and every other record live in the
Space's database, which is deliberately not included. A fresh deployment
starts with an empty database created by the migrations in `drizzle/`.

## Licence

No licence file is included in this snapshot.
