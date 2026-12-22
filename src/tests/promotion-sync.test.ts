import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SpotifyGateway } from '../lib/spotify/gateway.js';
import type { ArtistData, TrustedArtistsFile } from '../lib/types.js';
import { spotifyPlaylistWrites } from '../services/promotion-sync/adapters.js';
import {
  type PlaylistWrites,
  type PriorityChange,
  type PromotionSyncInput,
  type PromotionSyncPorts,
  type SyncDecision,
  syncPriorityChanges,
} from '../services/promotion-sync/index.js';
import { fixedPopularitySource } from '../services/week-collection/adapters.js';
import type { ReleaseReads } from '../services/week-collection/index.js';
import { memoryPlaylists } from './fixtures/memory-playlists.js';
import {
  type Catalog,
  fixtureReads,
  recordingWrites,
} from './fixtures/release-catalog.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

const WEEK = '05.06.26'; // window: 2026-05-30 … 2026-06-05
const IN_WINDOW = '2026-06-05';
const OUT_OF_WINDOW = '2024-01-01';

/** Full ArtistData; tests only read priority/score/spotifyId. */
function ac(
  priority: number | null,
  score: number,
  spotifyId: string | null = null,
): ArtistData {
  return {
    allWeekly: 0,
    bestOfAllWeekly: 0,
    latestPositionAW: 0,
    latestPositionBoAW: 0,
    recencyBonusAW: 0,
    recencyBonusBoAW: 0,
    score,
    priority,
    spotifyId,
  };
}

function trusted(artistCounts: Record<string, ArtistData>): TrustedArtistsFile {
  return { artistCounts } as unknown as TrustedArtistsFile;
}

function input(
  overrides: Partial<PromotionSyncInput> = {},
): PromotionSyncInput {
  return {
    unprocessedPlaylists: [],
    awTrackIds: new Set(),
    trustedArtists: trusted({}),
    minPopularity: 30,
    ...overrides,
  };
}

/** The catalog's weekly playlists are read through in-memory playlist reads. */
function ports(
  catalog: Catalog,
  reads: ReleaseReads,
  writes: PlaylistWrites,
  scores: Record<string, number> = {},
): PromotionSyncPorts {
  return {
    reads,
    playlists: memoryPlaylists(catalog.playlists ?? []).reads,
    popularity: fixedPopularitySource(scores),
    writes,
  };
}

const playlistList = (catalog: Catalog) =>
  (catalog.playlists ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    trackCount: p.tracks.length,
  }));

function kinds(decisions: SyncDecision[]): string[] {
  return decisions.map((d) => d.kind);
}

// ── Removal phase ────────────────────────────────────────────────────────────

test('removal: a demoted artist album is removed, a P1/P2-featured album stays', async () => {
  const catalog: Catalog = {
    artists: [],
    playlists: [
      {
        id: 'pl1',
        name: WEEK,
        tracks: [
          // Album A — only the demoted artist: removed whole.
          { id: 'a1', name: 'A1', artistNames: ['Alpha'], albumId: 'albA' },
          { id: 'a2', name: 'A2', artistNames: ['Alpha'], albumId: 'albA' },
          // Album B — demoted Alpha but features P1/P2 Beta: kept whole.
          {
            id: 'b1',
            name: 'B1',
            artistNames: ['Alpha', 'Beta'],
            albumId: 'albB',
          },
          // Album G — unrelated artist: untouched.
          { id: 'g1', name: 'G1', artistNames: ['Gamma'], albumId: 'albG' },
        ],
      },
    ],
  };
  const reads = fixtureReads(catalog);
  const writes = recordingWrites();

  const changes: PriorityChange[] = [{ artist: 'Alpha', from: 1, to: null }];
  const result = await syncPriorityChanges(
    changes,
    input({
      unprocessedPlaylists: playlistList(catalog),
      // Beta is still P1/P2; Alpha is gone.
      trustedArtists: trusted({ Beta: ac(1, 100, 'art-beta') }),
    }),
    ports(catalog, reads, writes),
  );

  assert.deepEqual(writes.removed.get('pl1'), ['a1', 'a2']);
  assert.equal(writes.added.size, 0);
  assert.equal(result.removed, 2);
  assert.equal(result.added, 0);
  // Album B recorded as kept, Album A as removed.
  assert.deepEqual(kinds(result.decisions), [
    'demotion-kept',
    'demotion-removed',
  ]);
  const removed = result.decisions.find((d) => d.kind === 'demotion-removed');
  assert.deepEqual(removed, {
    kind: 'demotion-removed',
    playlist: WEEK,
    artists: ['Alpha'],
    trackCount: 2,
  });
});

test('removal: the P1/P2 check ignores capitalisation differences between roster and Spotify', async () => {
  const catalog: Catalog = {
    artists: [],
    playlists: [
      {
        id: 'pl1',
        name: WEEK,
        tracks: [
          {
            id: 'b1',
            name: 'B1',
            artistNames: ['Alpha', 'BETA'],
            albumId: 'albB',
          },
        ],
      },
    ],
  };
  const writes = recordingWrites();

  const result = await syncPriorityChanges(
    [{ artist: 'Alpha', from: 1, to: null }],
    input({
      unprocessedPlaylists: playlistList(catalog),
      trustedArtists: trusted({ Beta: ac(1, 100, 'art-beta') }),
    }),
    ports(catalog, fixtureReads(catalog), writes),
  );

  assert.equal(writes.removed.size, 0);
  assert.deepEqual(kinds(result.decisions), ['demotion-kept']);
});

// ── Addition phase ───────────────────────────────────────────────────────────

test('addition: backfills the in-window release, excluding AW and existing tracks', async () => {
  const catalog: Catalog = {
    artists: [
      {
        id: 'art-d',
        name: 'Delta',
        albums: [
          {
            id: 'alb-x',
            name: 'X',
            type: 'album',
            release_date: IN_WINDOW,
            tracks: [
              { id: 't1', name: 'One', key: 'delta::one' },
              { id: 't2', name: 'Two', key: 'delta::two' },
              { id: 't3', name: 'Three', key: 'delta::three' },
            ],
          },
          {
            id: 'alb-old',
            name: 'Old',
            type: 'album',
            release_date: OUT_OF_WINDOW,
            tracks: [{ id: 'o1', name: 'Oldie', key: 'delta::oldie' }],
          },
        ],
      },
    ],
    // t2 already lives in the playlist; t3 is in All Weekly — both excluded.
    playlists: [
      {
        id: 'pl1',
        name: WEEK,
        tracks: [{ id: 't2', name: 'Two', artistNames: ['Delta'] }],
      },
    ],
  };
  const reads = fixtureReads(catalog);
  const writes = recordingWrites();

  const result = await syncPriorityChanges(
    [{ artist: 'Delta', from: null, to: 1 }],
    input({
      unprocessedPlaylists: playlistList(catalog),
      awTrackIds: new Set(['t3']),
      trustedArtists: trusted({ Delta: ac(1, 100, 'art-d') }),
    }),
    ports(catalog, reads, writes, { 'alb-x': 70 }),
  );

  assert.deepEqual(writes.added.get('pl1'), ['t1']); // out-of-window, t2, t3 all excluded
  assert.equal(writes.removed.size, 0);
  assert.equal(result.added, 1);
  assert.deepEqual(
    result.decisions.filter((d) => d.kind === 'release-found'),
    [{ kind: 'release-found', artist: 'Delta', release: 'X', type: 'album' }],
  );
});

test('addition: a release whose tracks are all already in the playlist is not reported found', async () => {
  // An AI find (or editorial find) already put Delta's whole release in the
  // week before Delta was promoted: the backfill has nothing left to add.
  const catalog: Catalog = {
    artists: [
      {
        id: 'art-d',
        name: 'Delta',
        albums: [
          {
            id: 'alb-x',
            name: 'X',
            type: 'album',
            release_date: IN_WINDOW,
            tracks: [
              { id: 't1', name: 'One', key: 'delta::one' },
              { id: 't2', name: 'Two', key: 'delta::two' },
            ],
          },
        ],
      },
    ],
    playlists: [
      {
        id: 'pl1',
        name: WEEK,
        tracks: [
          { id: 't1', name: 'One', artistNames: ['Delta'], albumId: 'alb-x' },
          { id: 't2', name: 'Two', artistNames: ['Delta'], albumId: 'alb-x' },
        ],
      },
    ],
  };
  const writes = recordingWrites();

  const result = await syncPriorityChanges(
    [{ artist: 'Delta', from: null, to: 1 }],
    input({
      unprocessedPlaylists: playlistList(catalog),
      trustedArtists: trusted({ Delta: ac(1, 100, 'art-d') }),
    }),
    ports(catalog, fixtureReads(catalog), writes, { 'alb-x': 70 }),
  );

  assert.equal(writes.added.size, 0);
  assert.equal(result.added, 0);
  assert.deepEqual(kinds(result.decisions), []);
});

test('addition: a single is not added when its song is already in the playlist from the album', async () => {
  // The fill added Delta's album; Delta is promoted later, and the backfill
  // finds an in-window single of an album song under its own track id.
  const catalog: Catalog = {
    artists: [
      {
        id: 'art-d',
        name: 'Delta',
        albums: [
          {
            id: 'alb-x',
            name: 'X',
            type: 'album',
            release_date: IN_WINDOW,
            tracks: [
              { id: 't1', name: 'One', key: 'delta::one' },
              { id: 't2', name: 'Two', key: 'delta::two' },
            ],
          },
          {
            id: 'sgl-two',
            name: 'Two',
            type: 'single',
            release_date: IN_WINDOW,
            tracks: [{ id: 's2', name: 'Two', key: 'delta::two' }],
          },
        ],
      },
    ],
    playlists: [
      {
        id: 'pl1',
        name: WEEK,
        tracks: [
          { id: 't1', name: 'One', artistNames: ['Delta'], albumId: 'alb-x' },
          { id: 't2', name: 'Two', artistNames: ['Delta'], albumId: 'alb-x' },
        ],
      },
    ],
  };
  const writes = recordingWrites();

  const result = await syncPriorityChanges(
    [{ artist: 'Delta', from: null, to: 1 }],
    input({
      unprocessedPlaylists: playlistList(catalog),
      trustedArtists: trusted({ Delta: ac(1, 100, 'art-d') }),
    }),
    ports(catalog, fixtureReads(catalog), writes, {
      'alb-x': 70,
      'sgl-two': 70,
    }),
  );

  assert.equal(writes.added.size, 0);
  assert.equal(result.added, 0);
});

test('addition: releases dropped by the popularity or variant filters show only their drop decision', async () => {
  const catalog: Catalog = {
    artists: [
      {
        id: 'art-d',
        name: 'Delta',
        albums: [
          {
            id: 'alb-low',
            name: 'Quiet',
            type: 'album',
            release_date: IN_WINDOW,
            tracks: [{ id: 'q1', name: 'Hush', key: 'delta::hush' }],
          },
          {
            id: 'alb-sped',
            name: 'Loud (Sped Up)',
            type: 'single',
            release_date: IN_WINDOW,
            tracks: [{ id: 's1', name: 'Loud', key: 'delta::loud-sped' }],
          },
        ],
      },
    ],
    playlists: [{ id: 'pl1', name: WEEK, tracks: [] }],
  };
  const writes = recordingWrites();

  const result = await syncPriorityChanges(
    [{ artist: 'Delta', from: null, to: 1 }],
    input({
      unprocessedPlaylists: playlistList(catalog),
      trustedArtists: trusted({ Delta: ac(1, 100, 'art-d') }),
    }),
    ports(catalog, fixtureReads(catalog), writes, {
      'alb-low': 10,
      'alb-sped': 70,
    }),
  );

  assert.equal(writes.added.size, 0);
  assert.deepEqual(kinds(result.decisions).sort(), [
    'low-popularity',
    'variant-stripped',
  ]);
});

test('addition: the lenient minPopularity bar decides whether a release survives', async () => {
  const make = (): Catalog => ({
    artists: [
      {
        id: 'art-d',
        name: 'Delta',
        albums: [
          {
            id: 'alb-mid',
            name: 'Midpop',
            type: 'album',
            release_date: IN_WINDOW,
            tracks: [{ id: 'm1', name: 'Mid', key: 'delta::mid' }],
          },
        ],
      },
    ],
    playlists: [{ id: 'pl1', name: WEEK, tracks: [] }],
  });

  const run = async (minPopularity: number) => {
    const catalog = make();
    const writes = recordingWrites();
    const result = await syncPriorityChanges(
      [{ artist: 'Delta', from: null, to: 1 }],
      input({
        unprocessedPlaylists: playlistList(catalog),
        trustedArtists: trusted({ Delta: ac(1, 100, 'art-d') }),
        minPopularity,
      }),
      ports(catalog, fixtureReads(catalog), writes, { 'alb-mid': 40 }),
    );
    return { result, writes };
  };

  const gated = await run(60); // 40 < 60 → gated out
  assert.equal(gated.writes.added.size, 0);
  assert.ok(gated.result.decisions.some((d) => d.kind === 'low-popularity'));

  const kept = await run(30); // 40 ≥ 30 → kept
  assert.deepEqual(kept.writes.added.get('pl1'), ['m1']);
});

test('addition: a release with no known popularity is not backfilled, and the drop is recorded', async () => {
  // A newly promoted artist can release several singles a week that Deezer
  // doesn't carry; only the one it knows to be popular belongs in the backfill.
  const single = (id: string, name: string, trackId: string) => ({
    id,
    name,
    type: 'single',
    release_date: IN_WINDOW,
    tracks: [{ id: trackId, name, key: `delta::${name.toLowerCase()}` }],
  });
  const catalog: Catalog = {
    artists: [
      {
        id: 'art-d',
        name: 'Delta',
        albums: [
          single('sgl-hit', 'Hit', 'h1'),
          single('sgl-obscure', 'Obscure', 'o1'),
        ],
      },
    ],
    playlists: [{ id: 'pl1', name: WEEK, tracks: [] }],
  };
  const writes = recordingWrites();

  const result = await syncPriorityChanges(
    [{ artist: 'Delta', from: 4, to: 2 }],
    input({
      unprocessedPlaylists: playlistList(catalog),
      trustedArtists: trusted({ Delta: ac(2, 20, 'art-d') }),
    }),
    ports(catalog, fixtureReads(catalog), writes, { 'sgl-hit': 70 }),
  );

  assert.deepEqual(writes.added.get('pl1'), ['h1']);
  assert.deepEqual(
    result.decisions.filter((d) => d.kind !== 'release-found'),
    [
      {
        kind: 'unknown-popularity',
        artist: 'Delta',
        release: 'Obscure',
        albumId: 'sgl-obscure',
      },
    ],
  );
});

test('no P1/P2 boundary crossings: nothing is read or written', async () => {
  const catalog: Catalog = {
    artists: [],
    playlists: [{ id: 'pl1', name: WEEK, tracks: [] }],
  };
  const writes = recordingWrites();
  const result = await syncPriorityChanges(
    [{ artist: 'Within', from: 3, to: 4 }], // both outside P1/P2
    input({ unprocessedPlaylists: playlistList(catalog) }),
    ports(catalog, fixtureReads(catalog), writes),
  );
  assert.equal(result.added, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.playlistsSynced, 0);
  assert.equal(writes.added.size, 0);
  assert.equal(writes.removed.size, 0);
});

// ── spotifyPlaylistWrites adapter ────────────────────────────────────────────
// Exercises the production adapter directly (not the recording fixture above),
// since a failed Spotify write must surface as a thrown error rather than be
// silently treated as done.

function fakeCtxWithFailingCall(error: Error): SpotifyGateway {
  return {
    async call() {
      return { success: false, error, kind: 'unknown' };
    },
  };
}

test('spotifyPlaylistWrites.addTracks throws when the Spotify call fails', async () => {
  const writes = spotifyPlaylistWrites(
    fakeCtxWithFailingCall(new Error('rate limited')),
  );
  await assert.rejects(writes.addTracks('pl1', ['t1']), /rate limited/);
});

test('spotifyPlaylistWrites.removeTracks throws when the Spotify call fails', async () => {
  const writes = spotifyPlaylistWrites(
    fakeCtxWithFailingCall(new Error('rate limited')),
  );
  await assert.rejects(writes.removeTracks('pl1', ['t1']), /rate limited/);
});
