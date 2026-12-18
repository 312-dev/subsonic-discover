# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Fixed playlists: `{ "name": ..., "fixed": [{ "artist", "title", "year" }] }` serves exactly
  those songs, in order, as previews of the original artist's recording (the earliest dated
  store match, from 25 results), resolved once and kept. They do not rotate; only owned and blocked songs leave. They build without
  `SD_LISTENBRAINZ_USER`, alone when it is unset.
- Re-recorded store versions ("Re-Recorded", "New Recording") are rejected as previews, like
  live and karaoke versions.
- A candidate bank for genre playlists (`SD_BANK`, on): candidates kept between runs with their
  tags, first-release year and flags, re-checked against heard, owned, offered and blocked at
  each build, expiring after `SD_BANK_DAYS` (90).
- A replenisher (`replenish` command, `SD_BANK_HOUR`, `SD_BANK_BEFORE_REFRESH`,
  `SD_BANK_BUDGET`) that refills the bank by the emptiest (playlist, era) bucket: Deezer
  decade playlists, related artists one step out, genre radio and, with `SD_AI_PROPOSE`,
  artists Claude proposes, each verified through MusicBrainz and a preview. Banked candidates
  are scored by the AI review at intake.
- Bank stock, targets and weeks of cover per bucket in `status`, `/admin/status` and the
  refresh stats.
- A Last.fm bank lane, run first, with `SD_LASTFM_API_KEY` (environment only): similar tracks
  of your top songs, similar artists of your top artists and the genres' tag artists, leaving
  out artists you know (`SD_LASTFM_SKIP_KNOWN`) and songs over `SD_LASTFM_MAX_PLAYCOUNT`
  plays. With the key, bank finds take genre tags from MusicBrainz and Last.fm, not
  ListenBrainz.
- `replenish` reports requests per lane and service, per Deezer endpoint and Last.fm method,
  and wall time spent on MusicBrainz, ListenBrainz and previews, and for the Last.fm lane where
  the songs it returned stopped (`lastfmFunnel`).
- Seeded playlists: a genre entry with `seeded` (`artists`, `library`, `startedBy`,
  `styleCap`) is steered by seed artists instead of your taste. Its bank lanes start only from
  its seeds, a seed's own songs come only as deep cuts, an artist whose career started after
  `startedBy` is left out (Deezer's earliest album, confirmed by MusicBrainz), and it is built
  from its own banked songs, shuffled by the week, one per artist, under a style cap. Its
  plays and stars stay out of your taste and send no ListenBrainz love. See
  docs/PLAYLISTS.md, "Seeded playlists".
- The `subsonicDiscover` OpenSubsonic extension (version 1), so a client can tell a
  preview-only discovery source from a library; see docs/CLIENTS.md.

- Era mixes for genre playlists (`eras`): each era's share of places is filled from its best
  candidates first, the rest from any year, with an optional `max` per era. Years are the
  song's first release; a candidate for a playlist with `years` or `eras` is dated on
  MusicBrainz when ListenBrainz does not report it.
- A `brief` per genre playlist for the AI review, which now drafts each playlist
  `SD_AI_REVIEW_DEPTH` (3) times its size, scores each track's fit from 1 to 10 and picks the
  best fits; it also drops radio standards, skits, alternate versions of well-known songs and
  tracks that miss the playlist's character.
- Genre playlists leave out recordings shorter than 75 seconds.
- A Deezer lane per genre playlist (with `SD_DEEZER_LANE`): artist radio of your top artists
  in the genre and top tracks of related artists new to you, dated and tagged through the
  MusicBrainz recording of each track's ISRC.
- Stock per genre playlist: the distinct artists it was filled from, per era, against three per
  place, in the refresh stats, `status` and `/admin/status`, with a warning when under target.

- Deezer lanes (`SD_DEEZER_LANE`, off by default): the Deezer artist radio of the artists you
  played most in the last year, and the top tracks of related artists you have never played,
  each with its ISRC and Deezer link. Deezer requests keep to 40 per 5 seconds and wait out a
  quota answer.
- AI artist scout (`SD_AI_SCOUT`, off by default): Claude scores the candidates' artists that
  are new to you against a taste profile built from your own listening, with web search, in
  one request a refresh (`SD_AI_SCOUT_ARTISTS`, 30, at most); the best move up among the new
  artists' places, those under 4 of 10 are left out, and scores with their reasons show in
  `status`. Scores are cached by artist for 8 weeks.
- Energy order (`SD_AI_ENERGY_ORDER`, off by default): every rebuilt playlist runs from its most
  exciting track to its calmest, by Claude's 1 to 10 rating of each song, one request a refresh,
  cached by recording. Only the order within a playlist moves; `"energyOrder": false` in a
  playlist definition keeps the built order.
- New Releases fills a thin week (`newReleases.fillFromYear`, on by default) with releases from
  earlier in the calendar year by artists you play now that you have heard nothing from, after
  the week's, by recent listens then newest. Before the fresh releases feed's 90 days they come
  from MusicBrainz, cached so a weekly run does not ask again. The feed is now read for its
  full 90 days.
- `SD_TASTE_EXCLUDE_PLAYLISTS`: playlists on your library server (a background playlist, say)
  whose songs do not count as recent listens of their artists; they stay heard. Upgrading
  counts the recent-listens window once more (about 30 seconds of ListenBrainz paging for a
  heavy listener), because each counted listen now records its song.

### Changed

- The replenisher works in rounds, every short bucket one step each, and sets a lane aside
  for a bucket when three of its steps in a row banked songs but none for that bucket.
- Bank lanes skip tracks that cannot add stock before any lookup, reuse the ISRC Deezer lists
  with a track, skip artists already banked, and look up a preview only while a bucket it
  lands in is under target.
- New Releases takes artists you play now: an artist needs `newReleases.recentListens` (5)
  listens in the last `newReleases.recentDays` (365) days, counted from your listen history by
  the history walk, and the playlist is ordered by those listens, the last 90 days counting
  twice, then by release date. Until the walk has counted back over the window, or with
  `SD_HISTORY_WALK=false`, it uses all-time listens alone, as before, and logs why.
- `newReleases.days` above 90 is refused when the configuration is read: ListenBrainz serves at
  most 90 days of fresh releases.

### Fixed

- `getOpenSubsonicExtensions` answers without a login, as the OpenSubsonic spec requires, so a
  client can read the extensions before it logs in. Every other method still needs one.
- The seeded playlists' career rule left out old artists Deezer lists only by reissues or
  later albums (an artist active since the 1950s dated 2004). Deezer's year now leaves an
  artist out only when MusicBrainz confirms the start is after `startedBy`; an artist
  MusicBrainz cannot place or read is kept. Exclusions recorded under the Deezer-only rule are
  dropped and judged again.
- A served song shows its first-release year, not the date of the store album its preview
  comes from, and a banked song is dated by its first release across the artist's recordings,
  so a remaster or compilation no longer gives it the reissue's year. A song whose dating
  lookup failed is tried again.
- The rest bucket of a genre playlist with eras counts only the years no era or other
  playlist owns, and a review move into a full playlist keeps each era's share.
- A new releases list whose sources fail keeps the copy served before instead of
  disappearing from a full refresh.
- Candidates hydrated from ListenBrainz metadata keep the first-release year it reports, so the
  AI review sees it as the song's year and MusicBrainz is not asked for it again.
- New releases: a reissue that MusicBrainz files under a new recording is left out when an
  artist of the release recorded the same song before (J.J. Cale's "Roll On"), and a new
  recording of a Christmas song is left out when only its MusicBrainz work is filed as holiday
  music ("Fairytale of New York", filed by Apple as Folk).

## [0.1.0] - 2026-12-08

First release.

### Added

- Weekly refresh from ListenBrainz: recommendations, Weekly Jams, Weekly Exploration, similar
  recordings and artists, peers, fresh releases; full listen history index; optional library
  index from your own Subsonic server.
- Playlists: Discover Weekly, genre playlists (your top genres, a fixed list, or playlist
  definitions of genres and years), Weekly Exploration, Earlier
  picks. Tracks are not offered again in a later week, and every refresh changes the song count so clients
  that compare it resync.
- iTunes preview lookup by Apple Music id or search with version rejection, cached, rate
  limited; optional Deezer fallback.
- Subsonic API 1.16.1 with OpenSubsonic `formPost` and `apiKeyAuthentication`; JSON and XML;
  password, token and API key auth.
- Stream relay with Range support and one re-lookup of expired preview links.
- New Releases playlist type: the last week's releases from artists you listen to.
- Optional AI review of the genre playlists (`SD_AI_REVIEW`, off by default): Claude, with web
  search, keeps, moves or drops each drafted track before a refresh commits, one request a
  refresh, verdicts cached by recording; any failure leaves the rules' result.
- Per-playlist reset days: `"refresh": { "day": "fri", "hour": 5 }` in a playlist definition;
  a run rebuilds only the playlists due and keeps the rest as served, start-up catches up each
  missed schedule on its own, `refresh --playlist ID` and `--schedule DAY`, each playlist's
  last and next reset in `status`, and a description that ends with when it resets.
- Genres as data: `genres/default.json`, extended or replaced by `genreDefinitions` in
  `config.json`, and `classify` to see which genre a record lands in and why.
- Candidate lanes sized from the places the playlists ask for, with `SD_RECOMMENDATIONS`,
  `SD_PEERS`, `SD_PEER_TRACKS` and `SD_SIMILARITY_SEEDS` to set them by hand.
- Genre playlists widened from your own listening in the genre (similar recordings, then
  similar artists) before tag radio; `seeds` and `tagRadio` per playlist; `status` shows where
  each playlist's tracks came from.
- Cover art with a preview badge (a white corner tab with a play triangle and "30s"), 1200 px
  by default and never upscaled, cached on disk, also for album and artist ids from earlier
  weeks.
- `coverArt` ids carry a version, so clients fetch the new cover after a refresh, a template
  change or a badge change.
- Playlist covers from SVG templates: `duotone` (default), `sleeve` and `mosaic` built in,
  user templates in `/data/templates`, per-playlist template and colour in `config.json`,
  `SD_COVER_TEMPLATE`, size variants for phone lists, text fitted with the template's fonts,
  photo treatments in sharp, and `cover` and `covers:preview` commands. Fonts: Bricolage
  Grotesque, Archivo and IBM Plex Mono under the SIL Open Font License.
- Hooks for star, unstar, rating, play, now playing and refresh, with the
  `navidrome-wishlist` and `generic-json` presets, a SQLite outbox with backoff and HMAC
  signatures.
- `/healthz`, token-protected `/admin/status`, `/admin/refresh` and `/admin/deliveries`; CLI
  with `refresh`, `status`, `deliveries` and `check-config`.
- Christmas and holiday music is left out by default (`SD_EXCLUDE_HOLIDAY`).
- Stars, ratings and scrobbles also apply to tracks from earlier weeks that a client still
  shows. Empty playlists are not listed.
- Audio and artwork are fetched only from Apple's hosts (and Deezer's CDN when its fallback is
  on); redirects are followed only to those hosts. Playback re-lookups and upstream streams
  have short deadlines.
- A refresh that finds no new track fails and keeps the previous playlists.
- An HTML page served in place of JSON (a bot check or maintenance page) is named in the log
  and waited out (15 s, 30 s, 60 s, 2 min) instead of failing as a JSON parse error.
- A refresh that fails because its sources failed, including the first run, is retried after
  5, 15, 30 and 60 minutes, then hourly; a failed history walk resumes on its own. Both show in
  `/admin/status`.
- One `info` log line per Subsonic call with method, status, duration, error code and bytes.
- Hook delivery rows are pruned after `SD_HOOK_RETENTION_DAYS`.
- A clear start-up error when the data directory is not writable.
- Docker image for linux/amd64 and linux/arm64.

[0.1.0]: https://github.com/312-dev/subsonic-discover/releases/tag/v0.1.0
