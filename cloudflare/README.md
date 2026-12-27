# Starfall on Cloudflare (free hosting)

This folder is the complete, public-web version of Starfall: the same
game, daily challenge, leaderboards, and 35 achievements, hosted
free on Cloudflare.

- **Game + API:** one Cloudflare Worker (`src/worker.ts`) serves the
  built game and a JSON API at `/api/*`.
- **Database:** Cloudflare D1 (SQLite) — scores, achievements,
  player stats, and run sessions.
- **Players:** no accounts. Each browser gets an anonymous player id
  (kept in `localStorage`) and an editable leaderboard name
  (in-game: **?** button → *Leaderboard name*).
- **Score integrity:** unchanged from the original. Every run needs
  a server-issued single-use session, submissions are idempotent,
  replays are rejected, and the server mathematically validates
  each run (timing, spawn ceilings, feasible score range, exact
  heart accounting, seeded daily schedule).

Everything runs inside Cloudflare's free tier for a game like this:
static files are served free, the Worker handles only API calls,
and D1's free allowance is far beyond what scores and sessions use.

---

## Deploy it (about 10 minutes, no terminal needed)

You need: a free Cloudflare account and this repository on GitHub.

### Step 1 — Create the database

1. Go to the [Cloudflare dashboard](https://dash.cloudflare.com/) and sign in.
2. In the left sidebar open **Storage & Databases → D1 SQL Database**.
3. Click **Create database**, name it exactly **`starfall-db`**, and create it.
4. On the database page, copy the **Database ID** (a long id like
   `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`).

### Step 2 — Paste the Database ID into the repo

1. On GitHub, open **`cloudflare/wrangler.toml`** in this repository.
2. Click the pencil (**Edit this file**).
3. Replace `REPLACE_WITH_YOUR_D1_DATABASE_ID` with the Database ID you copied:

   ```toml
   database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
   ```

4. Click **Commit changes**.

That's the only value you ever have to fill in.

### Step 3 — Connect the repo to Cloudflare Workers

1. In the Cloudflare dashboard, open **Workers & Pages**.
2. Click **Create** and choose **Import a repository** (connect
   GitHub when asked, and select this repository,
   `starfall-arcade`).
3. Configure the build exactly like this:

   | Setting | Value |
   | --- | --- |
   | Root directory | `cloudflare` |
   | Build command | `npm run build` |
   | Deploy command | `npx wrangler d1 migrations apply starfall-db --remote && npx wrangler deploy` |

   The deploy command first creates/updates the database tables
   (migrations are safe to re-run — already-applied ones are
   skipped), then publishes the Worker. Every future push to the
   repo redeploys the game automatically the same way.

4. Click **Deploy** and wait for the build to finish.

### Step 4 — Play

Cloudflare shows your game's address on the Worker's page — it
looks like:

```text
https://starfall.<your-subdomain>.workers.dev
```

Open it, tap **▶ Play**, and set your leaderboard name under the
**?** button. Share the link with anyone — every visitor plays on
the same leaderboard and the same daily challenge. You can also
paste this URL into the GitHub repo's **Website** field.

> First deploy note: if Cloudflare asks you to pick a
> `workers.dev` subdomain, choose any name you like — it becomes
> the middle part of your game's address.

---

## Prefer the terminal?

```bash
cd cloudflare
npm install
npx wrangler login
npx wrangler d1 create starfall-db   # paste the printed database_id into wrangler.toml
npm run deploy                       # build + migrate + deploy
```

## Run it locally

```bash
cd cloudflare
npm install
npm run build
npm run db:migrate:local   # create the local D1 tables
npm run dev                # http://127.0.0.1:8787
```

Then, in a second terminal, verify the whole API end to end
(plays two real runs as a fresh player, checks forgery/replay
rejection, daily ranking, leaderboard, achievements):

```bash
npm run smoke
# or against the live site:
STARFALL_URL=https://starfall.<your-subdomain>.workers.dev npm run smoke
```

`npm run regression` (local only, needs the local Worker above)
replays a first big run unlocking 20 achievements at once — the case
that once exceeded D1's 100 bound-variable-per-statement cap and
rolled back the save. Multi-row inserts are chunked to stay under
that cap; see `chunkByVariableBudget` in `src/server/actions.ts`.

`npm run typecheck` type-checks the client, Worker, and server.

## How it's put together

```text
cloudflare/
  index.html            Game page shell
  wrangler.toml         Worker + static assets + D1 binding config
  migrations/
    0001_init.sql       All tables and indexes (applied automatically on deploy)
  src/
    worker.ts           Routes /api/<action> to the server actions; serves the game
    server/
      actions.ts        Scores, boards, daily, achievements, run sessions
      achievements.ts   The 35-achievement catalog and evaluation
      daily.ts          Seeded daily challenge (shared with the client)
      game-rules.ts     Rules both sides enforce
      validation.ts     Mathematical run validation
      schema.ts         Drizzle schema for the D1 tables
    client/
      App.tsx           Game UI: menu, HUD, panels, overlays
      api.ts            Typed fetch client + anonymous player identity
      OneScreen.tsx     Full-viewport layout
      theme.css         Dawn/night design system
      game/             Engine: config, logic, live achievements, music
  scripts/smoke.mjs     End-to-end API smoke test
  scripts/regression-first-big-run.mjs
                        Local regression test: 20 simultaneous unlocks
```

The server and game code are the original Starfall code with only
the host boundary swapped: Muse's typed actions and verified viewer
became a Worker fetch handler and an anonymous per-browser player
id. No Muse runtime or SDK is involved — every dependency is a
public npm package.

## Honest limitations

- **Identity is per-browser.** Clearing browser storage starts a
  fresh player; copying your player id to another browser makes
  that browser you. There are no passwords to recover — by design,
  so anyone can just play.
- **Validation proves possibility, not humanity.** A scripted
  client that starts a session, waits out a plausible duration,
  and submits a physically feasible summary is indistinguishable
  from a good player without full server-side input replay (not
  implemented). Impossible scores, replays, backdated dailies, and
  forged runs are all rejected.
- **A fresh database.** The public game starts with an empty
  leaderboard; scores from any other copy of Starfall don't carry
  over.
