/**
 * Minimal Deezer API client for catalog lookups.
 * No authentication required — public endpoints only.
 */

const BASE_URL = 'https://api.deezer.com';
const MIN_INTERVAL_MS = 100; // 10 req/sec
/**
 * Error codes that pass with time: quota exceeded, service busy. Any other
 * (such as 800, no data) is Deezer's answer about what was asked.
 */
const TEMPORARY_ERRORS = new Set([4, 700]);

interface DeezerAlbumSearchResult {
  id: number;
  title: string;
  record_type: string;
  artist: { id: number; name: string };
}

interface DeezerTrack {
  id: number;
  title: string;
  rank: number;
  duration: number;
  explicit_lyrics: boolean;
}

/** One of an artist's top tracks: its Deezer rank and the album it's on. */
export interface DeezerTopTrack {
  album: number;
  rank: number;
}

export interface DeezerArtist {
  id: number;
  name: string;
  nb_fan: number;
}

/** One release in an artist's album list. */
export interface DeezerArtistAlbum {
  id: number;
  title: string;
  record_type: string;
  release_date: string;
}

export interface DeezerAlbumDetail {
  id: number;
  title: string;
  /** Barcode; matches Spotify's `external_ids.upc` for the same release. */
  upc?: string;
  fans: number;
  release_date: string;
  record_type: string;
  explicit_lyrics: boolean;
  nb_tracks?: number;
  genres?: { data: Array<{ name: string }> };
  tracks: { data: DeezerTrack[] };
}

/**
 * Fold a name for comparison: NFD-decompose, strip diacritics, lowercase.
 *
 * Deezer and Spotify disagree on Unicode normalization, so a raw comparison
 * drops real artists — "Sinéad Harnett", "Lila Iké", "Chlöe", "thủy" and
 * "Lolo Zouaï" all failed to resolve before this.
 */
export function foldName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}

/** What a client's requests have cost so far, retries included. */
export interface DeezerCallStats {
  calls: number;
  /** Answered 429; each is retried after a backoff. */
  rateLimited: number;
  /** Not ok, an error body, or no response at all. */
  failed: number;
  /** Time waiting on Deezer to answer; pacing and backoff excluded. */
  responseMs: number;
  /** Time spent backing off after 429s. */
  backoffMs: number;
}

export const emptyDeezerStats = (): DeezerCallStats => ({
  calls: 0,
  rateLimited: 0,
  failed: 0,
  responseMs: 0,
  backoffMs: 0,
});

/** The calls made between two snapshots of one client's stats. */
export function deezerStatsSince(
  before: DeezerCallStats,
  after: DeezerCallStats,
): DeezerCallStats {
  return {
    calls: after.calls - before.calls,
    rateLimited: after.rateLimited - before.rateLimited,
    failed: after.failed - before.failed,
    responseMs: after.responseMs - before.responseMs,
    backoffMs: after.backoffMs - before.backoffMs,
  };
}

export class DeezerClient {
  private lastRequestTime = 0;
  private mutex: Promise<void> = Promise.resolve();
  private readonly counts = emptyDeezerStats();
  private readonly throwOnFailure: boolean;

  /**
   * By default a failed request reads as null or an empty list. With
   * `throwOnFailure`, `searchAlbum` and `getAlbum` throw instead, for callers
   * that must tell a failure from Deezer not having the album.
   */
  constructor(opts: { throwOnFailure?: boolean } = {}) {
    this.throwOnFailure = opts.throwOnFailure ?? false;
  }

  /** A snapshot of this client's calls so far. */
  stats(): DeezerCallStats {
    return { ...this.counts };
  }

  /** Pace requests, serializing concurrent callers. */
  private async pace(): Promise<void> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const elapsed = Date.now() - this.lastRequestTime;
      const wait = MIN_INTERVAL_MS - elapsed;
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
      this.lastRequestTime = Date.now();
    } finally {
      release();
    }
  }

  /** What a failed request comes to: null, or a throw with `throwOnFailure`. */
  private failure(reason: string, path: string): null {
    if (this.throwOnFailure) {
      throw new Error(`Deezer lookup failed (${reason}): ${path}`);
    }
    return null;
  }

  private async fetch<T>(path: string, retries = 3): Promise<T | null> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      await this.pace();
      this.counts.calls++;
      const sentAt = Date.now();
      let res: Response;
      try {
        res = await fetch(`${BASE_URL}${path}`);
      } catch (e) {
        this.counts.failed++;
        throw e;
      } finally {
        this.counts.responseMs += Date.now() - sentAt;
      }

      if (res.status === 429) {
        this.counts.rateLimited++;
        const wait = Math.min(2 ** attempt * 1000, 10_000);
        this.counts.backoffMs += wait;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }

      if (!res.ok) {
        this.counts.failed++;
        return this.failure(`HTTP ${res.status}`, path);
      }

      const data = (await res.json()) as T & {
        error?: { code?: number; message?: string };
      };
      if (data.error) {
        this.counts.failed++;
        const { code, message } = data.error;
        return code !== undefined && TEMPORARY_ERRORS.has(code)
          ? this.failure(message ?? `error ${code}`, path)
          : null;
      }
      return data;
    }
    return this.failure('HTTP 429', path);
  }

  /**
   * `fetch` that also turns an unreachable Deezer into null, for lookups
   * whose callers must tell a failure apart from a genuine empty result.
   */
  private async tryFetch<T>(path: string): Promise<T | null> {
    try {
      return await this.fetch<T>(path);
    } catch {
      return null;
    }
  }

  /** Search for an album by artist + title. Returns top 3 results. */
  async searchAlbum(query: string): Promise<DeezerAlbumSearchResult[]> {
    const encoded = encodeURIComponent(query);
    const data = await this.fetch<{ data: DeezerAlbumSearchResult[] }>(
      `/search/album?q=${encoded}&limit=3`,
    );
    return data?.data ?? [];
  }

  /** Get full album details including tracks with rank. */
  async getAlbum(albumId: number): Promise<DeezerAlbumDetail | null> {
    return this.fetch<DeezerAlbumDetail>(`/album/${albumId}`);
  }

  /**
   * Resolve an artist name to a Deezer artist.
   *
   * Requires an exact (case- and diacritic-insensitive) name match on one of
   * the top hits — Deezer's search happily returns tribute acts and
   * soundalikes, and a wrong resolution silently poisons the whole
   * related-artist graph downstream.
   *
   * Returns `'not-found'` when Deezer has no such artist and null when the
   * lookup failed, so a failure is never mistaken for (or cached as) one.
   */
  async searchArtist(name: string): Promise<DeezerArtist | 'not-found' | null> {
    const data = await this.tryFetch<{ data?: DeezerArtist[] }>(
      `/search/artist?q=${encodeURIComponent(name)}&limit=10`,
    );
    if (!data?.data) return null;
    const target = foldName(name);
    const matches = data.data.filter((a) => foldName(a.name) === target);
    if (matches.length === 0) return 'not-found';

    // Deezer carries duplicate and impostor profiles under the same name —
    // "Fousheé" matched a profile with 4 fans, "Chlöe" one with 7. The
    // canonical artist is the one people actually follow.
    return matches.reduce((best, a) => (a.nb_fan > best.nb_fan ? a : best));
  }

  /**
   * Artists Deezer considers similar. This is the taste graph the whole
   * expansion rests on, since Spotify's related-artists endpoint has been
   * deprecated and returns 404 for apps registered after November 2024.
   *
   * Returns null when the lookup failed and an empty list only when Deezer
   * genuinely has no related artists.
   */
  async relatedArtists(artistId: number): Promise<DeezerArtist[] | null> {
    const data = await this.tryFetch<{ data?: DeezerArtist[] }>(
      `/artist/${artistId}/related?limit=25`,
    );
    return data?.data ?? null;
  }

  /**
   * The artist's releases (first 100). Returns null when the lookup failed
   * and an empty list only when the artist has none.
   */
  async artistAlbums(artistId: number): Promise<DeezerArtistAlbum[] | null> {
    const data = await this.tryFetch<{ data?: DeezerArtistAlbum[] }>(
      `/artist/${artistId}/albums?limit=100`,
    );
    return data?.data ?? null;
  }

  /** The artist's top 10 tracks; null when the lookup failed. */
  async topTracks(artistId: number): Promise<DeezerTopTrack[] | null> {
    const data = await this.tryFetch<{
      data?: Array<{ rank: number; album: { id: number } }>;
    }>(`/artist/${artistId}/top?limit=10`);
    return (
      data?.data?.map((t) => ({ album: t.album.id, rank: t.rank })) ?? null
    );
  }
}
