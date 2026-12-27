import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { vi } from 'vitest';
import type { Env, PlaybackRow, UserRow } from '../src/types';

export const ORIGIN = 'https://duo.test';

/** The real schema in an in-memory SQLite, behind the few D1 methods the Worker uses. */
export function makeEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));

  const statement = (sql: string, args: any[] = []) => ({
    bind: (...next: any[]) => statement(sql, next),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => sqlite.prepare(sql).run(...args),
  });

  const update = (table: string, key: string, id: string, values: object) =>
    sqlite
      .prepare(`UPDATE ${table} SET ${Object.keys(values).map((c) => `${c} = ?`).join(', ')} WHERE ${key} = ?`)
      .run(...(Object.values(values) as any[]), id);

  const env = {
    DB: { prepare: (sql: string) => statement(sql) },
    SPOTIFY_CLIENT_ID: 'client-id',
    SPOTIFY_CLIENT_SECRET: 'client-secret',
  } as unknown as Env;

  return {
    env,
    row: (id: string) => ({ ...sqlite.prepare('SELECT * FROM users WHERE id = ?').get(id) }) as unknown as UserRow,
    playback: (id: string) =>
      ({ ...sqlite.prepare('SELECT * FROM playback WHERE user_id = ?').get(id) }) as unknown as PlaybackRow,
    set: (id: string, values: Partial<UserRow>) => update('users', 'id', id, values),
    setPlayback: (id: string, values: Partial<PlaybackRow>) => update('playback', 'user_id', id, values),
  };
}

/**
 * Stands in for Spotify. `me` answers GET /v1/me from the access token it was
 * sent; every other API call reports no active session.
 */
export function mockSpotify(opts: { token?: () => Response; me: (accessToken: string) => Response }) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    calls.push(input);
    if (input === 'https://accounts.spotify.com/api/token') {
      return opts.token?.() ?? Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 });
    }
    if (input === 'https://api.spotify.com/v1/me') {
      return opts.me(new Headers(init?.headers).get('Authorization')!.replace('Bearer ', ''));
    }
    if (input === 'https://api.spotify.com/v1/me/player') return new Response(null, { status: 204 });
    return new Response(null, { status: 503 });
  });
  return calls;
}
