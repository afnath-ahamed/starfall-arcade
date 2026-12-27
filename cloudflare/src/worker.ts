// Starfall on Cloudflare Workers.
//
// One Worker serves everything:
//   - the built game (static assets, via the ASSETS binding —
//     Cloudflare serves matching files directly and only invokes
//     this Worker for paths with no asset, i.e. the API), and
//   - a JSON API at POST /api/<action> that runs the exact server
//     actions from src/server/actions.ts against the D1 database.
//
// Identity on the public web is anonymous and per-browser: the
// client generates a UUID once, stores it in localStorage, and
// sends it as `x-starfall-player-id` (plus the editable display
// name as `x-starfall-player-name`, URI-encoded) on every call.
// That id is the player key for runs, achievements, stats, daily
// attempts, and leaderboard entries. Score integrity does not rely
// on it: runs still need a server-issued single-use session and
// must pass the mathematical validation in src/server/validation.ts.

import { drizzle } from "drizzle-orm/d1";
import { ZodError } from "zod";
import {
  Actions,
  type ActionDef,
  type Ctx,
  type PlayerIdentity,
} from "./server/actions";
import * as schema from "./server/schema";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function identityFrom(request: Request): PlayerIdentity | null {
  const id = request.headers.get("x-starfall-player-id")?.trim() ?? "";
  if (!UUID_RE.test(id)) return null;
  let name: string | null = null;
  const rawName = request.headers.get("x-starfall-player-name");
  if (rawName) {
    try {
      const decoded = decodeURIComponent(rawName)
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 24);
      name = decoded || null;
    } catch {
      name = null;
    }
  }
  return { key: `player:${id.toLowerCase()}`, name, isOwner: false };
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const actionName = url.pathname.slice("/api/".length);

  if (actionName === "health") {
    return json({ ok: true, game: "starfall" });
  }
  if (request.method !== "POST") {
    return json({ error: "Use POST for the game API." }, 405);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const action = (Actions as Record<string, ActionDef<any, any> | undefined>)[
    actionName
  ];
  if (!action) return json({ error: "Unknown action." }, 404);

  const identity = identityFrom(request);
  if (!identity) {
    return json(
      { error: "Missing player identity. Reload the game and try again." },
      401,
    );
  }

  let args: unknown;
  try {
    const text = await request.text();
    args = text ? JSON.parse(text) : {};
  } catch {
    return json({ error: "Request body must be JSON." }, 400);
  }

  const db = drizzle(env.DB, { schema });
  const ctx: Ctx = {
    db: () => db,
    identity,
    // The client invalidates its own queries after mutations; there
    // is no server-push cache to invalidate on Cloudflare.
    invalidateQueries: () => {},
  };

  try {
    const parsedArgs = action.request.parse(args ?? {});
    const result = await action.handler(ctx, parsedArgs);
    return json(action.response.parse(result));
  } catch (error) {
    if (error instanceof ZodError) {
      const first = error.issues[0];
      return json(
        { error: first ? `${first.path.join(".")}: ${first.message}` : "Invalid request." },
        400,
      );
    }
    if (error instanceof Error) {
      // Raw database errors are not player copy (a D1 bound-variable
      // failure once reached the game-over panel verbatim). Log the
      // detail server-side and return a retryable message instead;
      // the client's retry is idempotent, so it cannot double-count.
      if (/D1_ERROR|SQLITE_ERROR|too many SQL variables/i.test(error.message)) {
        console.error("Database error in action", actionName, error);
        return json(
          { error: "The score database hiccuped. Please retry — retrying is safe and can't double-count." },
          500,
        );
      }
      // Action errors are written for players (expired session,
      // replay, validation failure) — surface them as-is.
      return json({ error: error.message }, 400);
    }
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }
    // Static game files. With the assets configuration in
    // wrangler.toml, matching files are served before this Worker
    // runs; this fallback covers everything else (SPA index).
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
