import { filterByPriority } from '../../domain/artists.js';
import { getValidDates, parseDate } from '../../domain/tracks.js';
import {
  itemsOf,
  type PlaylistItem,
  type PlaylistReads,
} from '../../lib/playlist-reads/index.js';
import { trackKey } from '../../lib/track-utils.js';
import type {
  FoundRelease,
  SimplePlaylist,
  TrustedArtistsFile,
} from '../../lib/types.js';
import {
  collect,
  createRun,
  discoverArtist,
  gate,
} from '../week-collection/engine.js';
import type {
  CollectionDecision,
  PopularitySource,
  ReleaseReads,
} from '../week-collection/index.js';

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * One artist's tier move during recalculation. Recalculation reports every
 * move; only P1/P2 boundary crossings are kept pending and acted on here.
 */
export interface PriorityChange {
  artist: string;
  from: number | null;
  to: number | null;
}

// ── Ports (the seam) ─────────────────────────────────────────────────────────

/** A weekly playlist's track as the removal phase sees it. */
export interface PlaylistTrackWithArtists {
  uri: string;
  id: string;
  name: string;
  artistNames: string[];
  albumId: string;
}

/**
 * Playlist mutation. The adapter owns Spotify's 100-item chunking and the
 * `spotify:track:` uri formatting; the module just hands over track ids.
 */
export interface PlaylistWrites {
  addTracks(playlistId: string, trackIds: string[]): Promise<void>;
  removeTracks(playlistId: string, trackIds: string[]): Promise<void>;
}

/**
 * Release reads are shared with week collection via the engine. Playlist
 * tracks come from playlist reads itself (ADR-0013), always with a live
 * snapshot check: the removal phase edits the very playlists the addition
 * phase reads next, so a listing's snapshot would be stale.
 */
export interface PromotionSyncPorts {
  reads: ReleaseReads;
  playlists: PlaylistReads;
  popularity: PopularitySource;
  writes: PlaylistWrites;
}

// ── Decisions + progress ─────────────────────────────────────────────────────

/**
 * The audit trail, returned as data. Addition reuses the week-collection
 * `CollectionDecision` kinds (release-found, variant, deluxe, …); removal adds
 * its own two.
 */
export type SyncDecision =
  | CollectionDecision
  | {
      kind: 'demotion-removed';
      playlist: string;
      artists: string[];
      trackCount: number;
    }
  | { kind: 'demotion-kept'; playlist: string; trackCount: number };

/** Liveness only — never carries decisions. */
export type PromotionProgressEvent =
  | { phase: 'start'; demoted: number; promoted: number; playlists: number }
  | {
      phase: 'playlist-synced';
      playlist: string;
      removed: number;
      added: number;
      /** Demoted artists whose tracks were removed (removal events). */
      removedArtists?: string[];
      /** Promoted artists whose tracks were added (addition events). */
      addedArtists?: string[];
    };

// ── Input / result ───────────────────────────────────────────────────────────

export interface PromotionSyncInput {
  /** Non-listened weekly playlists to reconcile (caller-discovered). */
  unprocessedPlaylists: SimplePlaylist[];
  /** All Weekly track ids — excluded from every addition. */
  awTrackIds: Set<string>;
  /** Authoritative (post-recalc) roster: the new P1/P2 set drives both phases. */
  trustedArtists: TrustedArtistsFile;
  /** Release popularity floor — already the stricter backfill bar (see `syncPending`). */
  minPopularity: number;
}

export interface PromotionSyncResult {
  removed: number;
  added: number;
  playlistsSynced: number;
  perPlaylist: Array<{ playlist: string; removed: number; added: number }>;
  decisions: SyncDecision[];
}

// ── Implementation ───────────────────────────────────────────────────────────

const isP1P2 = (p: number | null) => p === 1 || p === 2;

/** A playlist's tracks with their artist names and album id; slots without a track are skipped. */
function tracksWithArtists(items: PlaylistItem[]): PlaylistTrackWithArtists[] {
  return items.flatMap(({ track }) =>
    track
      ? [
          {
            uri: `spotify:track:${track.id}`,
            id: track.id,
            name: track.name,
            artistNames: track.artists.map((a) => a.name),
            albumId: track.album.id,
          },
        ]
      : [],
  );
}

/**
 * Reconcile already-published weekly playlists with a recalculation's priority
 * changes: remove the tracks of artists demoted out of P1/P2, and backfill
 * in-window releases from artists promoted into P1/P2.
 *
 * Shares the release-discovery + track-collection engine with `collectWeek`,
 * but has no editorial merge, no checkpoints, and matches each playlist's own
 * date rather than one Friday window. Removal treats an album as a unit: it
 * stays whole if any track belongs to a P1/P2 artist. Returns all decisions —
 * removal included — as data.
 */
export async function syncPriorityChanges(
  changes: PriorityChange[],
  input: PromotionSyncInput,
  ports: PromotionSyncPorts,
  onProgress?: (e: PromotionProgressEvent) => void,
): Promise<PromotionSyncResult> {
  const { reads, playlists, popularity, writes } = ports;
  const tracksOf = async (playlistId: string) =>
    tracksWithArtists(itemsOf(await playlists.tracks(playlistId)));
  const { unprocessedPlaylists, awTrackIds, trustedArtists, minPopularity } =
    input;

  const decisions: SyncDecision[] = [];
  const counts = new Map<string, { removed: number; added: number }>();
  const bump = (name: string, kind: 'removed' | 'added', n: number) => {
    const c = counts.get(name) ?? { removed: 0, added: 0 };
    c[kind] += n;
    counts.set(name, c);
  };
  const result = (): PromotionSyncResult => ({
    removed: [...counts.values()].reduce((s, c) => s + c.removed, 0),
    added: [...counts.values()].reduce((s, c) => s + c.added, 0),
    playlistsSynced: counts.size,
    perPlaylist: [...counts].map(([playlist, c]) => ({ playlist, ...c })),
    decisions,
  });

  const demoted = changes.filter((c) => isP1P2(c.from) && !isP1P2(c.to));
  const promoted = changes.filter((c) => !isP1P2(c.from) && isP1P2(c.to));
  if (demoted.length === 0 && promoted.length === 0) return result();

  onProgress?.({
    phase: 'start',
    demoted: demoted.length,
    promoted: promoted.length,
    playlists: unprocessedPlaylists.length,
  });

  // Lowercased like demotedNames: roster and Spotify capitalisation can differ.
  const p1p2Set = new Set(
    filterByPriority(trustedArtists.artistCounts, [1, 2]).map(([name]) =>
      name.toLowerCase(),
    ),
  );

  // ── Removal phase ──────────────────────────────────────────────────────────
  // An album is a unit: the whole album stays if any track has a P1/P2 artist
  // (it was added for that feature); otherwise the demoted artist's album group
  // is removed entirely.
  if (demoted.length > 0) {
    const demotedNames = new Set(demoted.map((d) => d.artist.toLowerCase()));

    for (const pl of unprocessedPlaylists) {
      const tracks = await tracksOf(pl.id);
      const albumGroups = new Map<string, PlaylistTrackWithArtists[]>();
      for (const t of tracks) {
        const key = t.albumId || t.id;
        const group = albumGroups.get(key);
        if (group) group.push(t);
        else albumGroups.set(key, [t]);
      }

      const removeIds: string[] = [];
      const removedArtists = new Set<string>();

      for (const [, group] of albumGroups) {
        const groupDemoted = group.some((t) =>
          t.artistNames.some((n) => demotedNames.has(n.toLowerCase())),
        );
        if (!groupDemoted) continue;
        const groupP1P2 = group.some((t) =>
          t.artistNames.some((n) => p1p2Set.has(n.toLowerCase())),
        );
        if (groupP1P2) {
          decisions.push({
            kind: 'demotion-kept',
            playlist: pl.name,
            trackCount: group.length,
          });
          continue;
        }
        for (const t of group) {
          removeIds.push(t.id);
          for (const n of t.artistNames) {
            if (demotedNames.has(n.toLowerCase())) removedArtists.add(n);
          }
        }
      }

      if (removeIds.length > 0) {
        await writes.removeTracks(pl.id, removeIds);
        bump(pl.name, 'removed', removeIds.length);
        decisions.push({
          kind: 'demotion-removed',
          playlist: pl.name,
          artists: [...removedArtists],
          trackCount: removeIds.length,
        });
        onProgress?.({
          phase: 'playlist-synced',
          playlist: pl.name,
          removed: removeIds.length,
          added: 0,
          removedArtists: [...removedArtists],
        });
      }
    }
  }

  // ── Addition phase ─────────────────────────────────────────────────────────
  if (promoted.length > 0) {
    // One run for the whole sync: an artist's album list is fetched once and
    // memoized across every playlist. The engine emits CollectionDecisions; we
    // fold them into the wider SyncDecision trail once the phase completes.
    const run = createRun({ reads, popularity });
    const additionDecisions = run.decisions;

    const promotedArtists = promoted.flatMap((change) => {
      const data = trustedArtists.artistCounts[change.artist];
      return data ? [{ name: change.artist, ...data }] : [];
    });

    for (const pl of unprocessedPlaylists) {
      if (promotedArtists.length === 0) break;
      const validDates = getValidDates(parseDate(pl.name));
      const foundReleases = new Map<string, FoundRelease>();

      for (const artist of promotedArtists) {
        const releases = await discoverArtist(run, artist, validDates);
        for (const r of releases ?? []) {
          if (!foundReleases.has(r.id)) foundReleases.set(r.id, r);
        }
      }

      if (foundReleases.size === 0) continue;

      // Unknown popularity is dropped here, unlike in week collection: a
      // backfill adds an artist's releases to every unprocessed playlist at
      // once, so a prolific one Deezer barely carries would flood them.
      const { kept } = await gate(run, foundReleases, minPopularity, 'drop');
      if (kept.size === 0) continue;

      // By key too: a single of a song the playlist already holds from its
      // album has its own track id.
      const existing = await tracksOf(pl.id);
      const { collected } = await collect(run, kept, {
        ids: new Set([...awTrackIds, ...existing.map((t) => t.id)]),
        keys: new Set(existing.map((t) => trackKey(t.artistNames, t.name))),
      });
      const trackIds = collected.flatMap((c) => c.trackIds);

      if (trackIds.length > 0) {
        await writes.addTracks(pl.id, trackIds);
        bump(pl.name, 'added', trackIds.length);
        const addedArtists = [
          ...new Set(collected.map((c) => c.release.artistName)),
        ];
        onProgress?.({
          phase: 'playlist-synced',
          playlist: pl.name,
          removed: 0,
          added: trackIds.length,
          addedArtists,
        });
      }
    }

    decisions.push(...additionDecisions);
  }

  return result();
}
