// Typed API client for the Cloudflare Worker.
//
// Same call shape the game UI already used (`api.getScores({...})`),
// but each call is a plain `fetch` POST to `/api/<action>` on this
// site. Types come from the server actions module (type-only import,
// erased at build time — no server code ships to the browser).
//
// Identity: an anonymous per-browser player id (UUID in
// localStorage) plus an editable display name. Both ride along as
// headers; the Worker treats the id as the player key.

import type { Actions as ActionsValue } from "../server/actions";

type Actions = typeof ActionsValue;

export type ApiResponse<
  _Api,
  K extends keyof Actions,
> = Awaited<ReturnType<Actions[K]["handler"]>>;

const PLAYER_ID_KEY = "starfall-player-id";
const PLAYER_NAME_KEY = "starfall-player-name";

export function getPlayerId(): string {
  let id = localStorage.getItem(PLAYER_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(PLAYER_ID_KEY, id);
  }
  return id;
}

export function getPlayerName(): string {
  return localStorage.getItem(PLAYER_NAME_KEY) ?? "";
}

export function setPlayerName(name: string): void {
  const trimmed = name.trim().slice(0, 24);
  if (trimmed) localStorage.setItem(PLAYER_NAME_KEY, trimmed);
  else localStorage.removeItem(PLAYER_NAME_KEY);
}

async function call<K extends keyof Actions>(
  action: K,
  args: Parameters<Actions[K]["handler"]>[1],
): Promise<ApiResponse<unknown, K>> {
  const name = getPlayerName();
  const response = await fetch(`/api/${String(action)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-starfall-player-id": getPlayerId(),
      ...(name ? { "x-starfall-player-name": encodeURIComponent(name) } : {}),
    },
    body: JSON.stringify(args ?? {}),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body
        ? String((body as { error: unknown }).error)
        : `Request failed (${response.status}).`;
    throw new Error(message);
  }
  return body as ApiResponse<unknown, K>;
}

type Api = {
  [K in keyof Actions]: (
    args: Parameters<Actions[K]["handler"]>[1],
  ) => Promise<ApiResponse<unknown, K>>;
};

export const api = new Proxy({} as Api, {
  get(_target, prop) {
    if (typeof prop !== "string") return undefined;
    return (args: unknown) =>
      call(prop as keyof Actions, args as never);
  },
});
