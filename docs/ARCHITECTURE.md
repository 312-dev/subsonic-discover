# Architecture

subsonic-discover is one Node.js process with a SQLite database. It has three jobs: build a
catalog of preview tracks once a week (the refresh), serve that catalog over the Subsonic API,
and deliver hook events.

```
            ListenBrainz  MusicBrainz  iTunes Search  (Deezer)   your Subsonic server
                 |             |             |           |               |
                 v             v             v           v               v
  scheduler -> RefreshJob: history index -> candidates -> filters -> previews -> playlists
  admin/CLI         |                                                     |
                    +------------------ one transaction ------------------+
                                             |
                                          SQLite (/data/subsonic-discover.db)
                                             |
            Subsonic client <-> HTTP server (src/app.ts) <-> Catalog (in memory)
                                   |       \
                     stream relay, covers   hooks outbox -> HookDispatcher -> your endpoints
```

## Modules

| Path                | Role                                                                            |
| ------------------- | ------------------------------------------------------------------------------- |
| `src/server.ts`     | Entry point: loads config, starts the app, handles SIGTERM and SIGINT.          |
| `src/cli.ts`        | `refresh`, `status`, `deliveries`, `check-config`.                              |
| `src/config.ts`     | Environment and `config.json` parsing and validation.                           |
| `src/app.ts`        | HTTP server: `/rest/*`, `/admin/*`, `/healthz`; wires everything together.      |
| `src/db.ts`         | SQLite schema, migrations, transactions, the cross-process lock.                |
| `src/refresh.ts`    | The refresh job: one run at a time, from history sync to commit.                |
| `src/scheduler.ts`  | Next and previous scheduled run times; one timer per schedule.                  |
| `src/ai-review.ts`  | The optional AI review of the genre playlists: request, cache, verdict checks.  |
| `src/ai-scout.ts`   | The optional AI artist scout: taste profile, request, cache, score order.       |
| `src/ai-energy.ts`  | The optional energy order: ratings request, cache, order within a playlist.     |
| `src/ai-propose.ts` | The optional AI artist proposer, the bank's last-resort lane.                   |
| `src/bank/`         | The candidate bank (store) and the replenisher that refills it by bucket.       |
| `src/sources/`      | ListenBrainz, MusicBrainz and Subsonic clients; the library and listen indexes. |
| `src/discovery/`    | Candidate gathering, normalisation, genre buckets, playlist building.           |
| `src/preview/`      | iTunes and Deezer clients, version matching, the cached resolver.               |
| `src/catalog/`      | Track and playlist types; the in-memory catalog the API reads.                  |
| `src/subsonic/`     | API handlers, auth, response rendering (JSON and XML), stream relay, cover art. |
| `src/hooks/`        | Templates and the outbox dispatcher.                                            |

## The refresh

Each playlist has a schedule: its definition's `refresh`, else `SD_REFRESH_DAY` and
`SD_REFRESH_HOUR` (`src/discovery/schedules.ts`). A scheduled run rebuilds the playlists of
the schedule that came due; `refresh` and `/admin/refresh` rebuild everything unless told
otherwise. Every run still writes a whole cycle: playlists it does not rebuild are copied in
unchanged with their `built_at`, their tracks are taken before anything is filled (no track is
in two served playlists), and they are not offered again. The lanes, genre ranking and year
lookups run only when a playlist that uses them is due. The cycle's stats record the
schedules it covered (`schedules`) and the playlists it rebuilt (`rebuilt`); start-up
catch-up compares each schedule's last run with its most recent scheduled time.

1. **Lock.** A row in `locks` makes the refresh exclusive across the server and the CLI. The
   owner string names the host, boot id, pid namespace, pid and a random per-process instance
   id. The holder renews it every 30 seconds and it expires after two minutes. A holder is
   replaced early only when it provably exited: same host, boot and pid namespace, another
   pid, and that pid is gone. A lock from another host (a container removed mid-refresh; the
   next one has a new host name) cannot be proved dead, so a refresh it blocks tries again a
   second after the lock expires, and again after each renewal while the holder is alive. A
   run that fails to renew is aborted, and the commit checks the lock inside its transaction.
   A cycle left `running` by a crash is marked failed.
2. **Library index** (optional). Pages through `search3` with an empty query on your server and
   keeps sets of recording MBIDs, ISRCs and normalised `artist|title` keys. Reads the songs of
   the playlists named in `SD_TASTE_EXCLUDE_PLAYLISTS` (`getPlaylists`, `getPlaylist`); when
   that read fails, the list read last time stays.
3. **Listen index.** First run: walks the whole ListenBrainz history backwards, 20 pages per
   pass, committing after each page so an interrupted walk resumes. Later runs fetch only
   listens newer than the last one seen. Keys are stored in `heard`. With a New Releases
   playlist or the Deezer lanes, the listens of the longest window in use (its `recentDays`,
   365 days for the lanes) are also kept by artist in `artist_listens`, counted back over the
   window on the first run after it is set. The songs of the library playlists named in
   `SD_TASTE_EXCLUDE_PLAYLISTS`, read in step 2 into `taste_excluded`, are skipped whenever
   those counts are read, as are the songs a seeded playlist has served (registered there
   when a cycle commits).
4. **Candidates.** Lanes are fetched in turn: recommendations, Weekly Jams, Weekly Exploration,
   Daily Jams, top tracks you have not heard lately, similar recordings, peers' top recordings,
   fresh releases, similar artists, Deezer artist radio and related new artists
   (`SD_DEEZER_LANE`, seeded from `artist_listens`, about 170 Deezer requests at 40 per 5
   seconds), library corners and related bands. Their depth follows the places the
   playlists ask for (`laneDepth`; `SD_RECOMMENDATIONS`, `SD_PEERS`, `SD_PEER_TRACKS` and
   `SD_SIMILARITY_SEEDS` override it), because most candidates are dropped as already heard.
   Lanes are merged round-robin and deduped on the match key, then one batched metadata call
   adds MBIDs, ISRCs, Apple Music links and genre tags.
5. **Filters.** Holiday (unless `SD_EXCLUDE_HOLIDAY=false`), blocked, owned, heard and
   already-offered candidates are dropped. "Already offered" means first offered more than
   `SD_OFFER_WINDOW_DAYS` (6) days ago: six, not seven, so a weekly refresh that starts a little
   early still counts last week's offers as old, while any rebuild within the week offers the
   same tracks again. Earlier picks draws from the previous cycle's tracks regardless of the
   window; after a rebuild in the same week, those are this week's tracks the new build did
   not use.
6. **Genres.** Your top artists' tags, weighted by listen count, rank genre buckets. For each
   bucket short of candidates, its own lanes add more, most personal first: recordings
   similar to your most played recordings in it, then similar artists' top tracks, then
   ListenBrainz tag radio, the only one for a genre you have no listening in. A
   record's bucket is that of its strongest curated tag per scope (recording 3, release group
   2, artist 1), not the sum of all its tags. The definitions' `claims` move records by era
   (pop and hard rock before 1990 to Classic Rock, Classic Rock from 1990 to Rock). A claim
   needs the year the song first came out; when a record's genre hangs on one and that year
   is not known (only a release or store year, which may be a reissue's), its first-release
   date is looked up on MusicBrainz and cached in `release_years`, for those records only.
   A track found through an artist without a recording MBID uses the artist's tags; Apple's
   broad genre names decide only when there are no curated genres. With `SD_AI_SCOUT`, the
   candidates' artists that are new to you are then scored by Claude against a taste profile
   (one request, cached by artist for 8 weeks in `ai_artist_scores`); the best move up among
   the new artists' places and those under 4 of 10 are left out.
7. **Previews.** Candidates with an Apple Music link are looked up in batches; the rest are
   searched one by one, lazily, only as far as the playlists need. A token bucket keeps iTunes
   requests under `SD_ITUNES_RATE` per minute. Hits and misses are cached.
8. **Playlists.** Discover Weekly first, then genre playlists (from the playlist definitions
   in `config.json` or the older settings, see docs/PLAYLISTS.md), Weekly Exploration and Earlier
   picks. Artist caps apply per playlist; no track appears in two playlists unless a genre
   playlist is defined as `shared`; a playlist that ends up empty is not published.
   A genre playlist with `eras` is filled era by era (`selectByEras`), then from any year.
   With `SD_AI_REVIEW=on`, the genre playlists are drafted `SD_AI_REVIEW_DEPTH` (3) times
   their size, and one request to Claude (a strict `submit_verdicts` tool, web search
   optional) reviews and scores the fit of the drafted tracks not reviewed before for their
   playlist; `applyReview` keeps, moves and drops by the verdicts and picks each playlist from
   its best fits, within its eras, before Weekly Exploration and Earlier picks are built. The
   verdicts come back through a tool, not JSON output, because web search results always
   carry citations and the API refuses citations with `output_config.format`. A failure of
   any kind leaves the rules' placement. With `SD_AI_ENERGY_ORDER=on`, once every playlist is
   chosen, one more request rates the songs not rated before (cached in `ai_energy`) and each
   rebuilt playlist not opted out is ordered from the highest energy to the lowest; its tracks
   do not change. A fixed playlist (src/discovery/fixed.ts) takes its listed songs in order,
   each resolved once and kept in `fixed_previews`, leaving out only owned and blocked ones;
   it skips the filters of step 5, the review and the energy order. Without
   `SD_LISTENBRAINZ_USER` a run builds the fixed playlists alone and skips steps 3, 4 and 6.
9. **Song count.** If the total number of songs equals last week's, one track is removed from
   Earlier picks (or added, or removed from the first playlist that can spare one). Only
   playlists this run rebuilt change, never a fixed playlist, and none is emptied for it. See below.
10. **Commit.** Tracks, playlists, entries, offered keys and cycle stats are written in one
    transaction. The API keeps serving the previous cycle until then, and reloads afterwards.

Between refreshes, an owned sweep (`src/owned-sweep.ts`, every `SD_OWNED_SWEEP_MINUTES`)
reads the library with the same paged `search3` and removes tracks the user has bought from
the current cycle's playlist entries. Each playlist that lost a track gets a changed time in
`meta` (`playlist_changed:<id>`), which `getPlaylists` reports as `changed`, so clients fetch
it again. The sweep is skipped while a refresh holds the lock.

At start the server logs one `start-up refresh:` line with its decision: `started` (no catalog
yet, or the last scheduled run was missed), `scheduled for <time>` (blocked by a lock from
another host), or `skipped because <reason>`.

### Failed refreshes

A refresh that finds no new track keeps the previous playlists. If any candidate source failed,
the error is retryable and the server schedules a retry (`Backoff` in `src/scheduler.ts`:
5, 15, 30, 60 minutes, then hourly, and none that would land after the next scheduled run). If
every source answered, or the configuration is incomplete, it throws `RefreshFinalError` and
is not retried. A history walk that fails or stops early lets the refresh go on with what is
indexed; `RefreshJob.resumeWalk` continues it later under the refresh lock (15, 30,
60 minutes, then hourly). Both timers show in `/admin/status`.

### Why the song count must change

Symfonium and some other clients check for changes by comparing the server's song count and
fetching the song at offset `count - 1`. With the same count, they skip the sync and the new
week never appears. `ensureCountChanges` in `src/discovery/build.ts` guarantees a different
count, and the tests in `test/build.test.ts` check it for every previous count from 1 to 12.

## Matching

`normalizeName` folds accents, lowercases, drops bracketed text, turns `&` into `and`, strips a
leading "the" and collapses punctuation. `normalizeTitle` also removes suffixes such as
" - 2011 Remaster". The match key is the lead artist (the first credited name) and the title.
Owned and heard checks try the recording MBID, then ISRCs, then every artist variant of the
credit with the title.

iTunes search results must pass `artistMatches` and `titleMatches` and must not be a different
version (`versionMismatch`: karaoke, tribute, "made famous by", cover, live, remix, acoustic,
demo, sped up, re-recorded and so on, unless the wanted title says the same).

## Rate limits

- **ListenBrainz**: a shared gate reads `X-RateLimit-Remaining` and `X-RateLimit-Reset-In`,
  keeps a reserve for foreground calls, and allows four requests in flight. 5xx and socket
  errors are retried. The history walk pauses 20 seconds between passes.
- **HTML instead of JSON.** A 2xx whose body is an HTML page (a bot check or maintenance page
  in front of the API) is `UpstreamPageError` (`src/http.ts` `readJson`). ListenBrainz,
  the labs host, MusicBrainz, iTunes and Deezer wait 15 s, 30 s, 60 s and 2 min
  (`retryTimings.pageBackoffMs`) and try again; for ListenBrainz the wait holds the whole gate
  and for iTunes the whole queue, as a 429 does. A lookup for a listener waiting on playback
  does not wait.
- **MusicBrainz**: one request every 1.1 seconds.
- **iTunes**: a token bucket (burst 3, `SD_ITUNES_RATE` per minute). A 403 or 429 pauses all
  iTunes requests for a minute.

## Serving

`Catalog` holds the committed cycle's playlists plus every starred track in memory and rebuilds
album and artist views from them. It reloads after a refresh and checks the database every few
seconds, so a refresh run from the CLI shows up in a running server.

`stream` relays the preview: the client's `Range` header goes upstream, status, length, range
and type come back, `Cache-Control: no-store` is set, Node's stream pipeline handles
backpressure, and a client disconnect aborts the upstream request. The upstream must send its
headers within 8 seconds (else 504). A 403, 404 or 410 from upstream triggers one fresh lookup
of the preview URL; that lookup bypasses the refresh's iTunes queue and gives up after
4 seconds, because a listener is waiting.

Audio and artwork are fetched only from allowlisted hosts (`src/upstream.ts`): Apple's
`*.itunes.apple.com` and `*.mzstatic.com`, Deezer's `*.dzcdn.net` when its fallback is on, and
the hosts of the `SD_*_API` overrides. Redirects are followed by hand, only to allowed hosts.

Each Subsonic call logs one `info` line with the method, HTTP status, duration, Subsonic error
code and, for `stream`, the bytes relayed. Credentials in the query string are checked before
a POST body is read, and form bodies are capped at 64 KB.

`getCoverArt` fetches the artwork at the requested size (default 1200, so a 1080 px wide phone
screen does not upscale it). Apple serves any size up to the original and never more, so art
smaller than the request is returned at its own size rather than upscaled. The badge
(`src/covers/badge.ts`) is drawn as vector paths at the output size: a white tab flush to the
configured corner, the corner pointing into the cover rounded, a play triangle and the preview
length ("30s") in Archivo ExtraBold outlines, about 34% by 16.5% of the cover. sharp
composites it and the JPEG is cached under `/data/cache/covers`, evicting the oldest files
past `SD_COVER_CACHE_MB`. Two requests for the same file share one render.

Playlist covers come from a template (`src/covers/`, `templates/`; see docs/COVERS.md).
`TemplateStore` finds it (user folder first, then built-in) and reloads it when a file in its
folder changes. `renderTemplate` picks the size variant, works out the colours, treats the art
in sharp, turns every `<text>` into vector paths with opentype.js (so no system fonts are
needed), and rasterises the SVG with sharp's librsvg. The cache key covers the template's
version and content hash, the playlist, the refresh (cycle id) and the size. A template that
fails to load falls back to `duotone`; one that fails to render falls back to the plain
mosaic.

Clients cache covers by their `coverArt` id, so every `coverArt` value carries a version of
what draws the picture, as an 8-digit hash after `_`. A playlist's (`pl-discover-weekly_3f9a2c1e`)
covers the cycle id, the template's name, version and content hash, and the colour override
(for the plain mosaic, the badge). A track's, album's or artist's (`tr-1001_5b0e77d2`) covers
only the badge: `BADGE_VERSION`, `SD_BADGE`, `SD_BADGE_POSITION` and the preview length, since
their art does not change. A new week, an edited template or a new badge gives new ids, and
clients fetch the new pictures. Handlers emit plain ids and `CoverService.versionCoverIds`
rewrites the response before it is serialised. A client keeps a playlist's entries, with the
`coverArt` ids they came with, until the playlist's `changed` moves (Symfonium sends
`getPlaylist` only then). So the same pass moves `changed` to the time the covers last changed
for a reason other than a refresh (badge, template or colour), kept in `meta` as
`cover_signature` and `cover_changed_at` so it survives restarts. The entity `id` fields never change, and
`getCoverArt` drops anything after the `_`, so a current, stale or missing version all return
the current cover.

## Hooks

API handlers call `HookDispatcher.emit`, which renders the body and inserts one `deliveries`
row per matching hook. A worker polls every five seconds for due rows, sends them (headers
expanded from the environment at send time), and records the outcome. About once an hour it
deletes delivered rows older than `SD_HOOK_RETENTION_DAYS` and keeps only the newest 1000
failed rows. See
[HOOKS.md](HOOKS.md).

## Data

| Table                                    | Holds                                                                                                                                                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracks`                                 | every track ever offered, with preview URL and metadata                                                                                                                                                                    |
| `cycles`                                 | one row per refresh: status, timing, stats                                                                                                                                                                                 |
| `playlists`, `playlist_entries`          | the playlists of each cycle, and when each was built                                                                                                                                                                       |
| `offered`                                | match keys and when first offered (not repeated later)                                                                                                                                                                     |
| `ai_verdicts`                            | AI review verdicts and fit scores by recording, playlist, rules described, model                                                                                                                                           |
| `fixed_previews`                         | the preview each fixed playlist song resolved to, kept for good (src/discovery/fixed.ts)                                                                                                                                   |
| `candidate_bank`                         | genre candidates kept between runs: tags, years, flags, preview found (src/bank/)                                                                                                                                          |
| `ai_artist_scores`                       | AI scout scores by artist, model, prompt version                                                                                                                                                                           |
| `ai_energy`                              | energy ratings by recording, model, prompt version                                                                                                                                                                         |
| `mb_cache`                               | MusicBrainz answers (New Releases fill, works, an artist's recordings of a song), the replenisher's lane steps run and songs dated, Deezer first releases and MusicBrainz artist starts for the career rule, library seeds |
| `heard`, `listen_state`                  | the listen index and the walk position                                                                                                                                                                                     |
| `artist_listens`                         | recent listens by artist (New Releases, Deezer seeds)                                                                                                                                                                      |
| `taste_excluded`                         | songs left out of taste: the playlists of `SD_TASTE_EXCLUDE_PLAYLISTS`, and every song a seeded playlist served (`playlist` set)                                                                                           |
| `plays`, `stars`, `ratings`, `blocklist` | user actions                                                                                                                                                                                                               |
| `preview_cache`                          | resolver hits and misses with expiry                                                                                                                                                                                       |
| `deliveries`                             | the hook outbox                                                                                                                                                                                                            |
| `release_years`                          | first-release years looked up on MusicBrainz                                                                                                                                                                               |
| `now_playing`                            | each user's client's current track, to time plays                                                                                                                                                                          |
| `meta`, `locks`                          | schema version, settings, the refresh lock                                                                                                                                                                                 |
