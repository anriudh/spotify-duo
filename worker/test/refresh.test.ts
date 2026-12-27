import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import worker from '../src/index';
import { makeEnv } from './helpers';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** person_a with an expired access token, so a poll has to use the stored refresh token. */
function setup(tokenResponse: () => Response, whileSpotifyAnswers: () => void = () => {}) {
  const db = makeEnv();
  db.set('person_a', { refresh_token: 'old-refresh', access_token: 'old-access', token_expires_at: 1 });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url !== TOKEN_URL) return new Response(null, { status: 204 });
    whileSpotifyAnswers();
    return tokenResponse();
  });
  const poll = () => worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 1, 12, 7) } as ScheduledController, db.env);
  return { ...db, poll };
}

const refused = (error: string) => () => Response.json({ error }, { status: 400 });
const NEW_LOGIN = { refresh_token: 'login-refresh', access_token: 'login-access', token_expires_at: 4_000_000_000_000 };

test('a refresh token Spotify has ended is cleared', async () => {
  const { poll, row } = setup(refused('invalid_grant'));
  await poll();
  expect(row('person_a')).toMatchObject({ refresh_token: null, access_token: null });
});

test('any other refusal keeps the link', async () => {
  for (const error of ['invalid_client', 'invalid_request']) {
    const { poll, row } = setup(refused(error));
    await poll();
    expect(row('person_a').refresh_token).toBe('old-refresh');
  }
});

test('a poll still using the old token cannot clear a sign-in that finished meanwhile', async () => {
  const s: ReturnType<typeof setup> = setup(refused('invalid_grant'), () => s.set('person_a', NEW_LOGIN));
  await s.poll();
  expect(s.row('person_a')).toMatchObject(NEW_LOGIN);
});

test('nor overwrite it with tokens renewed from the old one', async () => {
  const s: ReturnType<typeof setup> = setup(
    () => Response.json({ access_token: 'stale-access', refresh_token: 'stale-refresh', expires_in: 3600 }),
    () => s.set('person_a', NEW_LOGIN),
  );
  await s.poll();
  expect(s.row('person_a')).toMatchObject(NEW_LOGIN);
});

test('a normal renewal is saved, with or without a new refresh token', async () => {
  for (const refresh_token of [undefined, 'rotated']) {
    const { poll, row } = setup(() => Response.json({ access_token: 'renewed', refresh_token, expires_in: 3600 }));
    await poll();
    expect(row('person_a')).toMatchObject({ access_token: 'renewed', refresh_token: refresh_token ?? 'old-refresh' });
  }
});
