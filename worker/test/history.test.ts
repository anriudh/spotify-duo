import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import worker from '../src/index';
import { ORIGIN, makeEnv } from './helpers';

const HISTORY_URL = 'https://api.spotify.com/v1/me/player/recently-played?limit=1';

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** person_a linked, with song A stored and the player reporting no active session. */
function setup(stored: { is_playing: number; last_active_at: number }) {
  const db = makeEnv();
  db.set('person_a', { device_token: 'dev', refresh_token: 'r', access_token: 't', token_expires_at: Date.now() + 86_400_000 });
  db.setPlayback('person_a', { track_name: 'Song A', track_uri: 'uri:a', ...stored });

  const spotify = {
    player: () => new Response(null, { status: 204 }),
    history: (): Response => Response.json({ items: [] }),
    historyCalls: 0,
  };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url !== HISTORY_URL) return spotify.player();
    spotify.historyCalls++;
    return spotify.history();
  });

  const cron = (minute: number) =>
    worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 1, 12, minute) } as ScheduledController, db.env);
  const refresh = () =>
    worker.fetch(new Request(`${ORIGIN}/refresh`, { method: 'POST', headers: { Authorization: 'Bearer dev' } }), db.env);
  return { ...db, spotify, cron, refresh };
}

const played = (name: string, uri: string, at: number) => () =>
  Response.json({ items: [{ played_at: new Date(at).toISOString(), track: { name, uri, artists: [{ name: 'X' }] } }] });

test('an idle hour asks for history twice, however often a phone refreshes', async () => {
  const { spotify, cron, refresh, set } = setup({ is_playing: 0, last_active_at: 1 });
  for (let minute = 0; minute < 60; minute++) {
    await cron(minute);
    set('person_a', { last_forced_at: 0 });
    await refresh();
  }
  expect(spotify.historyCalls).toBe(2);
});

test('playback stopping asks once, and the row is marked stopped', async () => {
  const { spotify, cron, playback } = setup({ is_playing: 1, last_active_at: Date.now() - 60_000 });
  for (const minute of [7, 8, 9]) await cron(minute);
  expect(spotify.historyCalls).toBe(1);
  expect(playback('person_a')).toMatchObject({ is_playing: 0, track_name: 'Song A' });
});

test('an idle check without history keeps the song and counts as fresh', async () => {
  const { cron, playback } = setup({ is_playing: 0, last_active_at: 12345 });
  const before = Date.now();
  await cron(7);
  expect(playback('person_a')).toMatchObject({ is_playing: 0, track_name: 'Song A', last_active_at: 12345 });
  expect(playback('person_a').polled_at).toBeGreaterThanOrEqual(before);
});

test('the half-hourly check picks up a song played between checks', async () => {
  const { spotify, cron, playback } = setup({ is_playing: 0, last_active_at: Date.now() - 600_000 });
  spotify.history = played('Song C', 'uri:c', Date.now() - 300_000);
  await cron(29);
  expect(playback('person_a').track_name).toBe('Song A');
  await cron(30);
  expect(playback('person_a').track_name).toBe('Song C');
});

test('history older than the last song seen playing never replaces it', async () => {
  const { spotify, cron, playback } = setup({ is_playing: 1, last_active_at: Date.now() - 60_000 });
  spotify.history = played('Older', 'uri:old', Date.now() - 600_000);
  for (const minute of [7, 8, 30]) await cron(minute);
  expect(playback('person_a')).toMatchObject({ track_name: 'Song A', is_playing: 0 });
});

test('a song B paused, then closed, stays B on the next refresh', async () => {
  const { spotify, cron, refresh, playback } = setup({ is_playing: 1, last_active_at: Date.now() - 60_000 });
  const closed = spotify.player;
  spotify.player = () =>
    Response.json({ is_playing: false, progress_ms: 1, item: { name: 'Song B', uri: 'uri:b', artists: [{ name: 'X' }] } });
  spotify.history = played('Song A', 'uri:a', Date.now() - 120_000);
  await cron(7);
  spotify.player = closed;
  await refresh();
  expect(playback('person_a').track_name).toBe('Song B');
});
