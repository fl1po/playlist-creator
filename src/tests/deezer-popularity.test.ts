import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fetchDeezerPopularities } from '../lib/deezer-popularity.js';
import type { FoundRelease } from '../lib/types.js';

// ── Fake Deezer ─────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});

/** Fire every timer at once, so the client's backoff costs no real time. */
function skipWaits() {
  globalThis.setTimeout = ((fn: () => void) =>
    realSetTimeout(fn, 0)) as typeof setTimeout;
}

const errorBody = (code: number, message: string): Answer => ({
  body: { error: { type: 'Exception', message, code } },
});

type Answer = { status?: number; body?: unknown };

/** Answer album searches with `search` and album reads with `album`. */
function fakeDeezer(search: Answer, album: Answer = {}) {
  globalThis.fetch = (async (url: string | URL) => {
    const answer = String(url).includes('/search/album') ? search : album;
    return new Response(JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
    });
  }) as typeof fetch;
}

const HIT: Answer = {
  body: {
    data: [{ id: 9, title: 'Song', artist: { id: 1, name: 'Delta' } }],
  },
};

const releases = new Map<string, FoundRelease>([
  [
    'sgl',
    {
      id: 'sgl',
      name: 'Song',
      type: 'single',
      release_date: '2026-06-05',
      artistName: 'Delta',
      artistSpotifyId: 'art-d',
      priority: 2,
      score: 20,
    } as FoundRelease,
  ],
]);

// ── Failed lookups ──────────────────────────────────────────────────────────

test('a failed lookup leaves the release unknown by default', async () => {
  fakeDeezer({ status: 500 });
  assert.deepEqual(await fetchDeezerPopularities(releases), new Map());
});

test("failedLookup 'throw': a failed search rejects", async () => {
  fakeDeezer({ status: 500 });
  await assert.rejects(
    fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    /Deezer lookup failed \(HTTP 500\)/,
  );
});

test("failedLookup 'throw': a failed album read rejects", async () => {
  fakeDeezer(HIT, { status: 503 });
  await assert.rejects(
    fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    /Deezer lookup failed \(HTTP 503\)/,
  );
});

test("failedLookup 'throw': running out of retries on 429 rejects", async () => {
  skipWaits();
  fakeDeezer({ status: 429 });
  await assert.rejects(
    fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    /Deezer lookup failed \(HTTP 429\)/,
  );
});

test("failedLookup 'throw': a quota or busy error, sent with status 200, rejects", async () => {
  fakeDeezer(errorBody(4, 'Quota limit exceeded'));
  await assert.rejects(
    fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    /Deezer lookup failed \(Quota limit exceeded\)/,
  );
  fakeDeezer(errorBody(700, 'Service busy'));
  await assert.rejects(
    fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    /Deezer lookup failed \(Service busy\)/,
  );
});

test("failedLookup 'throw': Deezer not having the release is an answer, not a failure", async () => {
  fakeDeezer({ body: { data: [] } });
  assert.deepEqual(
    await fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    new Map(),
  );
  // A delisted album is still in the search index. Were it a failure, every
  // retry of the sync would fail on it.
  fakeDeezer(HIT, errorBody(800, 'no data'));
  assert.deepEqual(
    await fetchDeezerPopularities(releases, { failedLookup: 'throw' }),
    new Map(),
  );
});
