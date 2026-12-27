import * as db from './db';
import { SCOPES, exchangeCode, fetchAccountId, fetchPlayer, fetchRecentlyPlayed, getFreshAccessToken } from './spotify';
import type { Env, PlaybackRow, UserRow } from './types';

const FORCED_REFRESH_COOLDOWN_MS = 5_000;
/**
 * How stale stored playback may be before a read re-polls Spotify.
 *
 * This bounds one half of end-to-end latency; the phone's poll interval bounds
 * the other. Raising it here cannot be compensated for on the device, since a
 * faster client poll would just be served the same stale row.
 */
const STALE_AFTER_MS = 15_000;

/**
 * How often the cron asks for listening history while someone is idle. Spotify's
 * quota for it is small and seems shared with GET /v1/me, which sign-in needs: asking
 * every minute used it up and got both refused for hours.
 */
const HISTORY_EVERY_MINUTES = 30;

/** How long someone has to get through Spotify's login page. */
const LOGIN_TTL_MS = 10 * 60_000;
const STATE_COOKIE = '__Host-login_state';

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    switch (url.pathname) {
      case '/auth/login':
        return handleLogin(env, url);
      case '/auth/callback':
        return handleCallback(req, env, url);
      case '/state':
        return handleState(req, env);
      case '/refresh':
        return handleForcedRefresh(req, env);
      case '/me':
        return handleSetName(req, env);
      default:
        return new Response('Not found', { status: 404 });
    }
  },

  async scheduled(c: ScheduledController, env: Env): Promise<void> {
    await pollAll(env, new Date(c.scheduledTime).getUTCMinutes() % HISTORY_EVERY_MINUTES === 0);
  },
};

/**
 * Sign-in names no user: which row it belongs to is decided by the Spotify
 * account that comes back. The state lives only in this browser's cookie, so
 * starting a sign-in writes nothing to the database.
 */
function handleLogin(env: Env, url: URL): Response {
  const state = `${Date.now()}.${crypto.randomUUID()}`;

  const authorize = new URL('https://accounts.spotify.com/authorize');
  authorize.searchParams.set('client_id', env.SPOTIFY_CLIENT_ID);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
  authorize.searchParams.set('scope', SCOPES);
  authorize.searchParams.set('state', state);
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorize.toString(),
      'Set-Cookie': stateCookie(state, LOGIN_TTL_MS / 1000),
      'Cache-Control': 'no-store',
    },
  });
}

/** Nothing is stored until Spotify has named the account and a row is pinned to it. */
async function handleCallback(req: Request, env: Env, url: URL): Promise<Response> {
  const state = url.searchParams.get('state');
  if (!state || state !== readStateCookie(req) || !isFresh(state)) {
    return authPage(400, 'This sign-in has expired', '<p>Start again from the app, and finish in the same browser.</p>');
  }

  const code = url.searchParams.get('code');
  if (!code) return authPage(400, 'Spotify sign-in was not completed', '<p>Start again from the app.</p>');

  let tok;
  try {
    tok = await exchangeCode(env, code, `${url.origin}/auth/callback`);
  } catch (err) {
    console.error('sign-in failed:', String(err));
    return authPage(502, 'Could not complete Spotify sign-in', '<p>Start again from the app.</p>');
  }

  const accountId = await fetchAccountId(tok.access_token);
  if (!accountId) {
    return authPage(502, 'Spotify did not confirm the account', '<p>Nothing was changed. Try again in a minute.</p>');
  }

  const user = await db.getUserByAccountId(env, accountId);
  if (!user) {
    return authPage(
      403,
      'This Spotify account is not set up here',
      `<p>Nothing was changed. The account's ID, for whoever runs this:</p><p class="code">${escapeHtml(accountId)}</p>`,
    );
  }
  if (!tok.refresh_token) {
    return authPage(502, 'Spotify returned no refresh token', '<p>Start again from the app.</p>');
  }

  const deviceToken = user.device_token ?? crypto.randomUUID().replace(/-/g, '');
  await db.saveLinkedTokens(
    env,
    user.id,
    { access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: Date.now() + tok.expires_in * 1000 },
    deviceToken,
  );

  return authPage(
    200,
    `${user.display_name} is linked`,
    `<p>Paste this device token into the Android app. It is shown once per login:</p><p class="code">${deviceToken}</p>`,
  );
}

/** `__Host-` makes the browser refuse the cookie unless this exact host set it over HTTPS. */
function stateCookie(value: string, maxAgeSeconds: number): string {
  return `${STATE_COOKIE}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

function readStateCookie(req: Request): string | null {
  for (const part of (req.headers.get('Cookie') ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === STATE_COOKIE && value) return value;
  }
  return null;
}

/** The state starts with its issue time, so an old one fails even if the browser kept the cookie. */
function isFresh(state: string): boolean {
  const age = Date.now() - Number(state.split('.')[0]);
  return age >= 0 && age <= LOGIN_TTL_MS;
}

async function requireUser(req: Request, env: Env): Promise<UserRow | null> {
  const auth = req.headers.get('Authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  return db.getUserByDeviceToken(env, auth.slice(7));
}

/**
 * Poll-on-read: a read refreshes from Spotify when the stored rows are stale,
 * so data is fresh at the moment someone actually looks rather than however
 * long ago a background job last ran.
 *
 * Whoever reads polls *both* accounts, so you still see your partner's true
 * state even when their phone is off -- which is the whole reason the polling
 * lives server-side.
 */
async function handleState(req: Request, env: Env): Promise<Response> {
  const caller = await requireUser(req, env);
  if (!caller) return new Response('Unauthorized', { status: 401 });

  let rows = await loadRows(env);
  if (isStale(rows)) {
    await pollAll(env);
    rows = await loadRows(env);
  }
  return stateResponse(rows, caller.id, req.headers.get('If-None-Match'));
}

async function handleForcedRefresh(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const caller = await requireUser(req, env);
  if (!caller) return new Response('Unauthorized', { status: 401 });

  const now = Date.now();
  if (now - caller.last_forced_at >= FORCED_REFRESH_COOLDOWN_MS) {
    await db.markForced(env, caller.id, now);
    await pollAll(env);
  }
  return stateResponse(await loadRows(env), caller.id, null);
}

const DISPLAY_NAME_MAX = 20;

/**
 * Sets how the caller's name appears on the *other* person's widget. It has to
 * live server-side for exactly that reason: the partner's phone renders it.
 */
async function handleSetName(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const caller = await requireUser(req, env);
  if (!caller) return new Response('Unauthorized', { status: 401 });

  const body = await req.json<{ display_name?: unknown }>().catch(() => null);
  const raw = typeof body?.display_name === 'string' ? body.display_name : '';
  const name = raw.trim().replace(/[\p{Cc}]/gu, '');
  if (!name || name.length > DISPLAY_NAME_MAX) {
    return new Response(`display_name must be 1-${DISPLAY_NAME_MAX} characters`, { status: 400 });
  }

  await db.setDisplayName(env, caller.id, name);
  return stateResponse(await loadRows(env), caller.id, null);
}

interface Rows {
  users: UserRow[];
  playback: PlaybackRow[];
}

async function loadRows(env: Env): Promise<Rows> {
  const [users, playback] = await Promise.all([db.listUsers(env), db.listPlayback(env)]);
  return { users, playback };
}

/** Only linked users count; an unlinked one has polled_at 0 forever. */
function isStale({ users, playback }: Rows): boolean {
  const linked = new Set(users.filter((u) => u.refresh_token).map((u) => u.id));
  const relevant = playback.filter((p) => linked.has(p.user_id));
  if (!relevant.length) return false;
  return Date.now() - Math.min(...relevant.map((p) => p.polled_at)) > STALE_AFTER_MS;
}

function stateResponse({ users, playback }: Rows, callerId: string, ifNoneMatch: string | null): Response {
  const byId = new Map(playback.map((p) => [p.user_id, p]));

  const payload = users.map((u) => {
    const p = byId.get(u.id);
    return {
      id: u.id,
      // The device token already says who is asking, so the app never has to.
      is_self: u.id === callerId,
      display_name: u.display_name,
      needs_login: !u.refresh_token,
      is_playing: p ? p.is_playing === 1 : false,
      track_name: p?.track_name ?? null,
      artist_name: p?.artist_name ?? null,
      album_art_url: p?.album_art_url ?? null,
      album_uri: p?.album_uri ?? null,
      device_name: p?.device_name ?? null,
      progress_ms: p?.progress_ms ?? null,
      duration_ms: p?.duration_ms ?? null,
      polled_at: p?.polled_at ?? 0,
      last_active_at: p?.last_active_at ?? null,
    };
  });

  const etag = etagFor(playback, users, callerId);
  if (ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag } });
  }

  // server_time lets the client correct for phone clock skew when ticking progress.
  return new Response(JSON.stringify({ server_time: Date.now(), users: payload }), {
    headers: { 'Content-Type': 'application/json', ETag: etag, 'Cache-Control': 'no-cache' },
  });
}

/**
 * Deliberately excludes polled_at: while a user is idle nothing else changes, so
 * repeat pulls collapse to 304. While playing, progress_ms moves and the client
 * gets a fresh 200. The caller is included because is_self differs per phone.
 */
function etagFor(playback: PlaybackRow[], users: UserRow[], callerId: string): string {
  const linked = new Set(users.filter((u) => u.refresh_token).map((u) => u.id));
  const basis = playback
    .map((r) => [r.user_id, linked.has(r.user_id), r.is_playing, r.track_uri, r.progress_ms, r.device_name].join('|'))
    .sort()
    .concat(callerId)
    .join('~');

  let h = 5381;
  for (let i = 0; i < basis.length; i++) h = (((h << 5) + h + basis.charCodeAt(i)) | 0);
  return `W/"${(h >>> 0).toString(36)}"`;
}

async function pollAll(env: Env, historyDue = false): Promise<void> {
  const users = await db.listUsers(env);
  // Isolated per user so one failure cannot stop the other, but never silent:
  // a swallowed error here looks identical to "nobody is listening".
  await Promise.all(
    users.map((u) =>
      pollUser(env, u, historyDue).catch((err) => console.error(`poll failed for ${u.id}:`, String(err))),
    ),
  );
}

async function pollUser(env: Env, user: UserRow, historyDue: boolean): Promise<void> {
  const token = await getFreshAccessToken(env, user);
  if (!token) return;

  const now = Date.now();

  // A paused session still returns 200 here, so this covers playing and paused
  // alike and preserves the device. 204 means no active session at all.
  const snapshot = await fetchPlayer(token);
  if (snapshot === undefined) {
    console.warn(`${user.id}: player request failed, keeping stored state`);
    return;
  }
  if (snapshot) {
    await db.writePlayback(env, user.id, snapshot, now, snapshot.is_playing ? now : null);
    console.log(`${user.id}: playing=${snapshot.is_playing} "${snapshot.track_name}" on ${snapshot.device_name}`);
    return;
  }

  const prev = await db.getPlayback(env, user.id);

  // The player is checked every minute, so history only adds what started and
  // ended between two checks. Worth asking when playback stops, then rarely.
  if (!historyDue && prev?.is_playing !== 1) {
    await db.markStopped(env, user.id, now, false);
    return;
  }

  const recent = await fetchRecentlyPlayed(token);
  if (recent) {
    // Recently-played lags: a track only enters it after ~30s of play, and the
    // one that was on when the session ended is often still missing. If we saw
    // a different track playing *after* history's timestamp, our observation
    // is the truth and history would regress the widget to an older song.
    const historyStale =
      prev?.last_active_at != null &&
      recent.played_at != null &&
      recent.played_at < prev.last_active_at &&
      prev.track_uri !== recent.track_uri;
    if (historyStale) {
      await db.markStopped(env, user.id, now, prev!.is_playing === 1);
      console.log(
        `${user.id}: idle, keeping "${prev!.track_name}" (seen ${new Date(prev!.last_active_at!).toISOString()})` +
          ` over stale history "${recent.track_name}" (${new Date(recent.played_at!).toISOString()})`,
      );
      return;
    }
    await db.writePlayback(env, user.id, recent, now, recent.played_at);
    console.log(`${user.id}: idle, last played "${recent.track_name}"`);
    return;
  }

  await db.markStopped(env, user.id, now, prev?.is_playing === 1);
  console.log(`${user.id}: idle, no listening history available`);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Every way a sign-in can end. Clearing the cookie is what makes a state single use. `body` is HTML. */
function authPage(status: number, title: string, body: string): Response {
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
     <meta name="viewport" content="width=device-width,initial-scale=1">
     <title>Spotify Duo</title>
     <style nonce="${nonce}">
       body { font-family: system-ui; padding: 2rem; line-height: 1.5 }
       .code { font-family: ui-monospace, monospace; font-size: 1.1rem; word-break: break-all;
               background: #f4f4f5; padding: .75rem; border-radius: .5rem }
     </style>
     <h2>${escapeHtml(title)}</h2>
     ${body}</html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': stateCookie('', 0),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
