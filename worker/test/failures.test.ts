import { afterEach, expect, test, vi } from 'vitest';
import { fetchAccountId, fetchRecentlyPlayed } from '../src/spotify';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a refused request logs why, and still counts as no answer', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async () =>
    Response.json({ error: { status: 429, reason: 'QUOTA_EXCEEDED' } }, { status: 429, headers: { 'Retry-After': '3600' } }),
  );
  expect(await fetchAccountId('t')).toBeNull();
  expect(await fetchRecentlyPlayed('t')).toBeNull();
  expect(warn.mock.calls.flat()).toEqual([
    'profile request failed: 429 reason=QUOTA_EXCEEDED retry-after=3600',
    'history request failed: 429 reason=QUOTA_EXCEEDED retry-after=3600',
  ]);

  vi.stubGlobal('fetch', async () => new Response('not json', { status: 503 }));
  expect(await fetchRecentlyPlayed('t')).toBeNull();
  expect(warn).toHaveBeenLastCalledWith('history request failed: 503 reason=none retry-after=none');
});
