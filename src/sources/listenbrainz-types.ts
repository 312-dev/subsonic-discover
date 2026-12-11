/**
 * Payload shapes for the ListenBrainz JSON API (https://listenbrainz.readthedocs.io).
 *
 * Only the fields this project reads are declared, and each was observed on a live response.
 */
import type { Tag, TagScopes } from '../discovery/genre.ts';

export interface LbArtistStat {
  /** Null for artists MusicBrainz cannot resolve. */
  artist_mbid: string | null;
  artist_name: string;
  listen_count: number;
}

export interface LbArtistMetadataEntry {
  artist_mbid: string;
  name?: string;
  tag?: { artist?: Tag[] };
}

export interface LbFreshRelease {
  artist_credit_name: string;
  artist_mbids: string[];
  caa_id: number | null;
  caa_release_mbid: string | null;
  confidence?: number;
  release_date: string;
  release_group_mbid: string;
  release_group_primary_type: string | null;
  /** "Live", "Compilation", "Remix" and so on; null for a plain release. */
  release_group_secondary_type?: string | null;
  release_mbid: string;
  release_name: string;
}

export interface LbPlaylistSummary {
  playlist: { identifier: string; title: string };
}

export interface LbPlaylistTrack {
  album?: string;
  creator: string;
  identifier: string | string[];
  title: string;
  extension?: {
    'https://musicbrainz.org/doc/jspf#track'?: {
      additional_metadata?: { caa_id?: number | null; caa_release_mbid?: string | null };
    };
  };
}

export interface LbRecommendation {
  recording_mbid: string;
  score: number;
}

export interface LbUrlRel {
  type: string;
  url: string;
}

export interface LbRecordingMetadataEntry {
  artist?: { name: string; artists?: Array<{ artist_mbid: string; name: string }> };
  recording?: {
    name: string;
    length?: number;
    isrcs?: string[];
    first_release_date?: string;
    url_rels?: LbUrlRel[];
  };
  release?: {
    name?: string;
    mbid?: string;
    release_group_mbid?: string;
    year?: number;
    caa_id?: number | null;
    caa_release_mbid?: string | null;
  };
  tag?: TagScopes;
}

export type LbRecordingMetadata = Record<string, LbRecordingMetadataEntry>;

export interface LbRecordingStat {
  artist_name: string;
  track_name: string;
  recording_mbid: string | null;
  release_name: string | null;
  release_mbid: string | null;
  caa_id: number | null;
  caa_release_mbid: string | null;
  listen_count: number;
}

export interface LbSimilarArtist {
  artist_mbid: string;
  name: string;
  comment: string | null;
  reference_mbid: string | null;
  score: number;
}

export interface LbSimilarRecording {
  recording_mbid: string;
  recording_name: string;
  artist_credit_name: string;
  release_name: string | null;
  release_mbid: string | null;
  caa_id: number | null;
  caa_release_mbid: string | null;
  reference_mbid: string | null;
  score: number;
}

export interface LbSimilarUser {
  user_name: string;
  similarity: number;
}

/** An entry from `/1/popularity/top-recordings-for-artist/{mbid}`. Carries tags already. */
export interface LbPopularRecording {
  artist_name: string;
  artist_mbids?: string[];
  recording_mbid: string;
  recording_name: string;
  release_name?: string | null;
  release_mbid?: string | null;
  caa_id?: number | null;
  caa_release_mbid?: string | null;
  total_listen_count?: number;
  tags?: Tag[];
}

/** An entry from `/1/lb-radio/tags`. Bare MBIDs that need metadata hydration. */
export interface LbTagRadioRecording {
  recording_mbid: string;
  percent: number;
  tag_count: number;
  source: string;
}

export interface LbListen {
  listened_at: number;
  track_metadata: {
    artist_name: string;
    track_name: string;
    /** As submitted by the player; `artist_mbids` only when the player sent them. */
    additional_info?: { recording_mbid?: string | null; artist_mbids?: string[] | null };
    /** ListenBrainz's match to MusicBrainz; absent for a listen it could not match. */
    mbid_mapping?: { recording_mbid?: string | null; artist_mbids?: string[] | null };
  };
}
