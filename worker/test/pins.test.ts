import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import worker from '../src/index';
import { makeEnv, mockSpotify } from './helpers';

const IN_AN_HOUR = () => Date.now() + 3_600_000;
const runCron = (env: any) => worker.scheduled({} as ScheduledController, env);

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('each linked user is pinned to their own account, without logging it', async () => {
  const { env, row, set } = makeEnv();
  set('person_a', { refresh_token: 'ra', access_token: 'token-a', token_expires_at: IN_AN_HOUR() });
  set('person_b', { refresh_token: 'rb', access_token: 'token-b', token_expires_at: IN_AN_HOUR() });
  mockSpotify({ me: (t) => Response.json({ account_id: `account-of-${t}` }) });

  await runCron(env);

  expect(row('person_a').spotify_account_id).toBe('account-of-token-a');
  expect(row('person_b').spotify_account_id).toBe('account-of-token-b');
  const logged = [console.log, console.warn, console.error].flatMap((f) => vi.mocked(f).mock.calls.flat()).join(' ');
  expect(logged).not.toContain('account-of');
});

test('a filled pin is never replaced and an unlinked user is never pinned', async () => {
  const { env, row, set } = makeEnv();
  set('person_a', { refresh_token: 'ra', access_token: 'token-a', token_expires_at: IN_AN_HOUR(), spotify_account_id: 'kept' });
  const calls = mockSpotify({ me: () => Response.json({ account_id: 'other' }) });

  await runCron(env);

  expect(row('person_a').spotify_account_id).toBe('kept');
  expect(row('person_b').spotify_account_id).toBeNull();
  expect(calls).not.toContain('https://api.spotify.com/v1/me');
});

test('one account failing leaves its pin empty and does not stop the other', async () => {
  const { env, row, set } = makeEnv();
  set('person_a', { refresh_token: 'ra', access_token: 'token-a', token_expires_at: IN_AN_HOUR() });
  set('person_b', { refresh_token: 'rb', access_token: 'token-b', token_expires_at: IN_AN_HOUR() });
  mockSpotify({ me: (t) => (t === 'token-a' ? new Response('no', { status: 403 }) : Response.json({ account_id: 'b' })) });

  await runCron(env);

  expect(row('person_a').spotify_account_id).toBeNull();
  expect(row('person_b').spotify_account_id).toBe('b');
});

test('sign-in is still off', async () => {
  const { env } = makeEnv();
  for (const path of ['/auth/login', '/auth/callback']) {
    expect((await worker.fetch(new Request(`https://duo.test${path}`), env)).status).toBe(404);
  }
});
