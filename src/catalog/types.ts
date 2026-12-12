/** A playable preview track as stored in the catalog. */
export interface Track {
  /** `tr-<Apple track id>` or `dz-<Deezer track id>`; stable across cycles. */
  id: string;
  provider: 'itunes' | 'deezer';
  providerTrackId: string;
  title: string;
  artist: string;
  album: string;
  /** `al-<Apple collection id>` (or `dzal-` for Deezer). */
  albumId: string;
  /** `ar-<Apple artist id>` (or `dzar-` for Deezer). */
  artistId: string;
  year: number | null;
  genre: string | null;
  /** The genre bucket used for genre playlists, when one could be determined. */
  bucket?: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  isrc: string | null;
  recordingMbid: string | null;
  /** The store page for the track (Apple Music or Deezer). */
  appleUrl: string | null;
  previewUrl: string;
  /** Artwork URL as the store returned it; resized on demand. */
  artworkUrl: string | null;
  storefront: string | null;
  /** Normalized `artist|title`, the identity used for dedupe, blocking and never-repeat. */
  matchKey: string;
  source: string | null;
  createdAt: number;
}

export interface Playlist {
  id: string;
  name: string;
  comment: string;
  trackIds: string[];
  /** When the playlist was last rebuilt; null in cycles from before per-playlist schedules. */
  builtAt?: number | null;
}

/** One committed refresh: its playlists, in display order. */
export interface Cycle {
  id: number;
  finishedAt: number;
  playlists: Playlist[];
  stats: RefreshStats | null;
}

export interface RefreshStats {
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  candidatesBySource: Record<string, number>;
  candidatesTotal: number;
  filtered: { blocked: number; owned: number; heard: number; offered: number; excluded: number };
  previews: { resolved: number; missed: number; cached: number };
  playlists: Record<string, number>;
  /**
   * Per playlist, where its tracks came from: `pool` (the week's candidate lanes), `personal`
   * (a genre's lanes seeded from your own listening in it), `tag radio` (ListenBrainz tag
   * radio for the genre) and `new releases`.
   */
  provenance?: Record<string, Record<string, number>>;
  /**
   * The schedules this run rebuilt in full (`scheduleKey`, such as "fri-05"), and the
   * playlists it rebuilt; the rest were carried over. Missing in runs that rebuilt everything
   * before per-playlist schedules.
   */
  schedules?: string[];
  rebuilt?: string[];
  /**
   * The AI review, when on (SD_AI_REVIEW): the model, tracks sent and reused from earlier
   * refreshes, what it changed, any problem that left tracks to the rules, and each verdict
   * with its reason next to where the rules had put the track.
   */
  aiReview?: {
    model: string;
    sent: number;
    cached: number;
    received: number;
    problem: string | null;
    reviewed: number;
    kept: number;
    moved: number;
    dropped: number;
    unplaced: number;
    verdicts: Array<{
      artist: string;
      title: string;
      recordingMbid: string | null;
      from: string;
      to: string | null;
      action: 'keep' | 'move' | 'drop';
      reason: string;
      confidence: 'high' | 'medium' | 'low';
      cached: boolean;
    }>;
  };
  /** The energy order's run (see ai-energy.ts), when SD_AI_ENERGY_ORDER is on. */
  /**
   * Per genre playlist rebuilt, the distinct artists it was filled from, against its target
   * (see `PlaylistStock` in discovery/build.ts).
   */
  depth?: Record<
    string,
    {
      target: number;
      artists: number;
      banked: number;
      candidates: number;
      eras: Array<{
        era: string;
        places: number;
        target: number;
        artists: number;
        banked: number;
        weeks: number | null;
      }>;
      short: boolean;
    }
  >;
  /**
   * The candidate bank this run: candidates offered to the genre playlists from it, removed as
   * heard, owned, blocked or offered, expired, and added from what the playlists left.
   */
  bank?: { offered: number; removed: number; expired: number; added: number };
  /** The replenish run that refilled the bank before this refresh, when one ran. */
  replenish?: {
    stoppedBy: string;
    durationMs: number;
    requests: { deezer: number; musicbrainz: number; listenbrainz: number; itunes: number };
    previews: { found: number; missed: number };
    scored: number;
    proposed?: { artists: number; verified: number };
  };
  energyOrder?: {
    model: string;
    sent: number;
    cached: number;
    received: number;
    problem: string | null;
    /** The playlists whose order moved. */
    reordered: string[];
  };
  /** The AI artist scout's run (see ai-scout.ts), when it ran. */
  aiScout?: {
    model: string;
    newArtists: number;
    sent: number;
    cached: number;
    received: number;
    problem: string | null;
    /** Candidates left out because their artist scored below the minimum. */
    leftOut: number;
    artists: Array<{
      artist: string;
      score: number;
      reason: string;
      confidence: 'high' | 'medium' | 'low';
      cached: boolean;
    }>;
  };
  songCount: number;
  previousSongCount: number;
  libraryTracks: number | null;
  heardKeys: number;
  requests: Record<string, number>;
  warnings: string[];
}
