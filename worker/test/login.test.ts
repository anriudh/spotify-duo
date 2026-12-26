import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import worker from '../src/index';
import { ORIGIN, makeEnv, mockSpotify } from './helpers';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const LINKED = {
  spotify_account_id: 'owner-account',
  device_token: 'owner-device-token',
  refresh_token: 'owner-refresh',
  access_token: 'owner-access',
  token_expires_at: 1,
};

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Opens /auth/login as a browser would, keeping the state and the cookie. */
async function startLogin(env: any) {
  const res = await worker.fetch(new Request(`${ORIGIN}/auth/login`), env);
  const setCookie = res.headers.get('Set-Cookie')!;
  return {
    res,
    setCookie,
    cookie: setCookie.split(';')[0]!,
    state: new URL(res.headers.get('Location')!).searchParams.get('state')!,
  };
}

function finishLogin(env: any, state: string | null, cookie: string | null, params: Record<string, string> = { code: 'c' }) {
  const url = new URL(`${ORIGIN}/auth/callback`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (state !== null) url.searchParams.set('state', state);
  return worker.fetch(new Request(url, { headers: cookie ? { Cookie: cookie } : {} }), env);
}

const profile = (accountId: string) => () => Response.json({ account_id: accountId });

describe('starting', () => {
  test('sets a locked-down short-lived cookie and leaves the database alone', async () => {
    const { env, row } = makeEnv();
    const before = [row('person_a'), row('person_b')];
    const { res, setCookie, state } = await startLogin(env);

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('Location')!).origin).toBe('https://accounts.spotify.com');
    expect(setCookie).toBe(`__Host-login_state=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
    expect([row('person_a'), row('person_b')]).toEqual(before);
  });
});

describe('the right account', () => {
  test('signs in and keeps its device token', async () => {
    const { env, row, set } = makeEnv();
    set('person_a', LINKED);
    mockSpotify({ me: profile('owner-account') });
    const { state, cookie } = await startLogin(env);
    const res = await finishLogin(env, state, cookie);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('owner-device-token');
    expect(row('person_a')).toMatchObject({ device_token: 'owner-device-token', refresh_token: 'new-refresh', access_token: 'new-access' });
  });

  test('is given a working device token when it has none, on its own row only', async () => {
    const { env, row, set } = makeEnv();
    set('person_a', LINKED);
    set('person_b', { spotify_account_id: 'partner-account' });
    const before = row('person_a');
    mockSpotify({ me: profile('partner-account') });
    const { state, cookie } = await startLogin(env);
    const res = await finishLogin(env, state, cookie);

    const token = row('person_b').device_token!;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(await res.text()).toContain(token);
    expect(row('person_a')).toEqual(before);
  });

  test('gets a page that is not cached, leaks no referrer and runs nothing', async () => {
    const { env, set } = makeEnv();
    set('person_a', LINKED);
    mockSpotify({ me: profile('owner-account') });
    const { state, cookie } = await startLogin(env);
    const { headers } = await finishLogin(env, state, cookie);

    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(headers.get('Content-Security-Policy')).toMatch(/^default-src 'none'; style-src 'nonce-[\w-]+';/);
    expect(headers.get('Set-Cookie')).toContain('Max-Age=0');
  });
});

describe('rejected with both rows unchanged and no token shown', () => {
  async function expectRejected(status: number, spotify: Parameters<typeof mockSpotify>[0], pinned = true) {
    const { env, row, set } = makeEnv();
    set('person_a', { ...LINKED, spotify_account_id: pinned ? LINKED.spotify_account_id : null });
    const before = [row('person_a'), row('person_b')];
    mockSpotify(spotify);
    const { state, cookie } = await startLogin(env);
    const res = await finishLogin(env, state, cookie);
    const body = await res.text();

    expect(res.status).toBe(status);
    expect(body).not.toContain('owner-device-token');
    expect(body).not.toContain('new-access');
    expect(body).not.toContain('new-refresh');
    expect([row('person_a'), row('person_b')]).toEqual(before);
    return body;
  }

  test('a stranger', async () => {
    expect(await expectRejected(403, { me: profile('stranger<b>') })).toContain('stranger&#60;b&#62;');
  });
  test('the right person when no account is pinned', () => expectRejected(403, { me: profile('owner-account') }, false));
  test('profile returns 403', () => expectRejected(502, { me: () => new Response('no', { status: 403 }) }));
  test('profile returns 500', () => expectRejected(502, { me: () => new Response('no', { status: 500 }) }));
  test('profile times out', () =>
    expectRejected(502, {
      me: () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
    }));
  test('profile has no account_id', () => expectRejected(502, { me: () => Response.json({ id: 'owner-account' }) }));
  test('profile is not JSON', () => expectRejected(502, { me: () => new Response('<html>') }));
  test('no refresh token', () =>
    expectRejected(502, { me: profile('owner-account'), token: () => Response.json({ access_token: 'x', expires_in: 3600 }) }));
  test('code exchange fails, without echoing what Spotify said', async () => {
    const body = await expectRejected(502, {
      me: profile('owner-account'),
      token: () => new Response('upstream detail', { status: 400 }),
    });
    expect(body).not.toContain('upstream detail');
  });
});

describe('a bad state never reaches Spotify', () => {
  async function setup() {
    const { env, row, set } = makeEnv();
    set('person_a', LINKED);
    const calls = mockSpotify({ me: profile('owner-account') });
    const before = row('person_a');
    const login = await startLogin(env);
    const expectBlocked = async (res: Response) => {
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain('owner-device-token');
      expect(calls).not.toContain(TOKEN_URL);
      expect(row('person_a')).toEqual(before);
    };
    return { env, calls, row, expectBlocked, ...login };
  }

  test('missing', async () => {
    const { env, cookie, expectBlocked } = await setup();
    await expectBlocked(await finishLogin(env, null, cookie));
    await expectBlocked(await finishLogin(env, '', cookie));
  });
  test('empty state and empty cookie do not match each other', async () => {
    const { env, expectBlocked } = await setup();
    await expectBlocked(await finishLogin(env, '', '__Host-login_state='));
  });
  test('another browser, with no cookie or its own', async () => {
    const { env, state, expectBlocked } = await setup();
    const other = await startLogin(env);
    await expectBlocked(await finishLogin(env, state, null));
    await expectBlocked(await finishLogin(env, state, other.cookie));
  });
  test('expired, even if the browser still sends the cookie', async () => {
    const { env, state, cookie, expectBlocked } = await setup();
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000 + 1000, toFake: ['Date'] });
    await expectBlocked(await finishLogin(env, state, cookie));
  });
  test('without a usable issue time', async () => {
    const { env, expectBlocked } = await setup();
    for (const s of ['abc', `${Date.now() + 60_000}.future`]) {
      await expectBlocked(await finishLogin(env, s, `__Host-login_state=${s}`));
    }
  });
  test('cancelled at Spotify', async () => {
    const { env, state, cookie, expectBlocked } = await setup();
    await expectBlocked(await finishLogin(env, state, cookie, { error: 'access_denied' }));
  });
  test('reused, once the browser has dropped the cookie as told', async () => {
    const { env, state, cookie, calls, row } = await setup();
    const first = await finishLogin(env, state, cookie);
    expect(first.status).toBe(200);
    expect(first.headers.get('Set-Cookie')).toMatch(/^__Host-login_state=; .*Max-Age=0/);

    const after = row('person_a');
    const second = await finishLogin(env, state, null);
    expect(second.status).toBe(400);
    expect(calls.filter((c) => c === TOKEN_URL)).toHaveLength(1);
    expect(row('person_a')).toEqual(after);
  });
});
