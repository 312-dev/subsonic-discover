# subsonic-discover

Weekly discovery playlists built from your ListenBrainz history, served to any Subsonic client
as 30 second previews.

subsonic-discover is a small server that speaks the Subsonic API. Once a week it reads your
ListenBrainz recommendations, similar artists and listening peers, drops everything you have
already heard or already own, finds a 30 second preview for each track in the iTunes catalogue,
and publishes a "Discover Weekly" playlist plus a few genre playlists. Point Symfonium (or any
Subsonic client) at it as a second server: the previews show up next to your own library, and
starring one can add it to a wishlist through a webhook.

![Discover Weekly in Symfonium](docs/screenshots/discover-weekly.png)

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Symfonium setup](#symfonium-setup)
- [How refreshes work](#how-refreshes-work)
- [Behaviour](#behaviour)
- [Playlist covers](#playlist-covers)
- [Hooks](#hooks)
- [Configuration](#configuration)
- [Previews and terms](#previews-and-terms)
- [Privacy](#privacy)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License and credits](#license-and-credits)

## Features

- **Discover Weekly**: 30 tracks, at most 2 per artist, from ListenBrainz recommendations,
  your Weekly Jams and Weekly Exploration, similar recordings, similar artists, fresh releases
  and the top tracks of users with similar taste; optionally (`SD_DEEZER_LANE`) Deezer's artist
  radio of the artists you play most and its related artists that are new to you.
- **Genre playlists** named `Discover: <Genre>` for your top genres, or for a list you choose,
  with an optional era mix; `SD_DEEZER_LANE` also widens a short one with Deezer radio of your
  top artists in that genre.
- **Seeded playlists** steered by a list of seed artists instead of your taste (say, a "Roots"
  list of older rock and blues), kept apart from your taste both ways; see
  [docs/PLAYLISTS.md](docs/PLAYLISTS.md#seeded-playlists).
- **Fixed playlists** of exact songs you list (artist and title), served as previews of the
  original artist's recording, the same every week; see
  [docs/PLAYLISTS.md](docs/PLAYLISTS.md#fixed-playlists).
- **Weekly Exploration** mirrored from ListenBrainz, and **Earlier picks**: last week's tracks
  you did not play.
- **Never repeats**: a track offered in an earlier week is never offered again (a second
  refresh within `SD_OFFER_WINDOW_DAYS`, 6, rebuilds the same week), and nothing you have
  listened to (on ListenBrainz or here) or own (on your own Subsonic server) is offered. A
  fixed playlist is the exception: it keeps its songs, leaving out only those you own.
- **Previews stream through the server** with Range support, so seeking works and the client
  never talks to Apple directly.
- **Cover art** with a small white corner tab (a play triangle and "30s") so previews are easy
  to tell from your own music,
  and [playlist covers](#playlist-covers) drawn from templates you can swap or write yourself.
- **Hooks**: star, rate, play and refresh events can call any HTTP endpoint, with a
  ready-made preset for a Navidrome wishlist, retries from a SQLite outbox and optional HMAC
  signatures.
- **One container**, one volume, no external database.

## Quick start

```sh
docker run -d --name subsonic-discover \
  -p 4534:4534 \
  -v subsonic-discover-data:/data \
  -e SD_USER=listener \
  -e SD_PASSWORD=change-me \
  -e SD_LISTENBRAINZ_USER=your-listenbrainz-name \
  ghcr.io/312-dev/subsonic-discover:latest
```

The container runs as uid 1000. The named volume above is created with the right owner. To
keep the data in a host folder instead, create the folder and hand it to that user first,
otherwise the server stops with "the data directory /data is not writable by uid 1000":

```sh
mkdir -p data && sudo chown -R 1000:1000 data
docker run ... -v "$PWD/data:/data" ...
```

Or copy [`docker-compose.example.yml`](docker-compose.example.yml) to `docker-compose.yml`, fill
in the values and run `docker compose up -d`.

On first start the server walks your ListenBrainz history (a few minutes for a large one) and
builds the first set of playlists. Until that finishes, clients see an empty library. Follow
along with `docker logs -f subsonic-discover`.

Then add a server in your client:

| Field    | Value                      |
| -------- | -------------------------- |
| URL      | `http://<host>:4534`       |
| Username | the value of `SD_USER`     |
| Password | the value of `SD_PASSWORD` |

Without Docker (Node.js 22.18 or newer):

```sh
npm ci && npm run build
SD_USER=listener SD_PASSWORD=change-me SD_LISTENBRAINZ_USER=your-name npm start
```

## Symfonium setup

![Symfonium provider settings](docs/screenshots/symfonium-provider.png)

1. **Add a media provider**: Settings, Media providers, Add, then pick "Subsonic". Enter the
   URL, username and password from the quick start. Leave "Use legacy authentication" off.
2. **Sync**: Symfonium syncs the whole catalog (a few hundred songs) in seconds.
3. **Keep previews out of your library views (optional)**: Settings, Interface, Source
   filter. Hide the subsonic-discover provider. Library tabs, search, shuffle, album and artist
   lists then show only your own music. Playlists opened from a Home row and playlist children
   in Android Auto are not filtered by Source filter, so the Discover playlists stay reachable
   there. Smart playlists with "Inherit libraries" follow the global filter.
4. **Home row**: add a "Playlists" row and pin Discover Weekly, or add each playlist as its own
   row.
5. **Auto sync**: Settings, Media providers, subsonic-discover, enable periodic sync (daily
   is enough). See [How refreshes work](#how-refreshes-work) for why each refresh is detected.

Starring a preview in Symfonium sends `star` to the server, which fires the
`track.starred` hook. Giving a preview one star blocks it.

More client notes, including Feishin and DSub, are in [docs/CLIENTS.md](docs/CLIENTS.md).

## How refreshes work

A refresh runs every Monday at 05:00 server time by default (`SD_REFRESH_DAY`,
`SD_REFRESH_HOUR`, `TZ`). A playlist definition can reset on a day of its own, such as a new
releases list on Friday (`"refresh": { "day": "fri" }`, see
[docs/PLAYLISTS.md](docs/PLAYLISTS.md#reset-days)); Discover Weekly, Weekly Exploration and
Earlier picks always follow the global schedule. Each scheduled run rebuilds only the
playlists due that day and leaves the others as they are, still served. Each playlist's
description ends with when it resets ("Updates every Friday."). A refresh also runs:

- on start, for each schedule that has no catalog yet or whose last run was missed while the
  server was down; only that schedule's playlists are rebuilt (`SD_REFRESH_ON_START`);
- on `POST /admin/refresh` (needs `SD_ADMIN_TOKEN`), rebuilding everything;
- on `node dist/cli.js refresh` (in Docker: `docker exec subsonic-discover node dist/cli.js refresh`),
  rebuilding everything, or with `--playlist ID` (repeatable) one playlist, or with
  `--schedule fri` the playlists on one schedule.

Only one refresh runs at a time, across the server and the CLI. While it runs, clients keep
getting the previous week's playlists; the new catalog appears in one atomic commit. A refresh that
finds no new track at all (ListenBrainz down, a mistyped user name) fails and keeps the
previous playlists.

When a refresh fails because its sources failed (an outage, or a bot-check page in front of
ListenBrainz), it is retried after 5, 15, 30 and 60 minutes, then hourly, until one commits or
the next scheduled refresh comes round; this also covers a failed first run.
`/admin/status` shows the pending retry under `refresh.retry`. A refresh that ran with every
source answering and still found nothing new is not retried. When only the listen-history walk
fails, the refresh commits with what is indexed and the walk resumes on its own 15, 30 and
60 minutes later, then hourly (`refresh.walkResume`).

**Auto-sync in clients.** Symfonium checks for library changes cheaply: it compares the song
count and asks for the last song with `search3?songOffset=<count-1>`. If the count did not
change, it assumes nothing did and skips the sync. subsonic-discover therefore makes sure
every refresh changes the total song count, by one song in the "Earlier picks" playlist when
nothing else differs. Your client sees the new week without a manual full sync. A run that
rebuilds only some playlists changes only those: it takes the last track off one of them that
has more than one, and logs a warning when none has a track to spare.

## Behaviour

- **Matching your own library.** With `SD_LIBRARY_URL` set, every song on your server is
  indexed with `search3` and an empty query (some servers need `""`, which is tried next).
  A candidate is owned if its recording MBID, ISRC or normalised artist and title match.
- **Heard tracks.** Your complete ListenBrainz history is indexed once and then kept up to date
  incrementally; a walk that is interrupted resumes where it stopped. Plays scrobbled to this
  server count as heard too. Set `SD_HISTORY_WALK=false` to use only recent listens; the New
  Releases playlist then picks by all-time listens alone, as it cannot count recent ones.
- **Leaving a playlist out of your taste.** `SD_TASTE_EXCLUDE_PLAYLISTS` names playlists on your
  library server, such as a background playlist you leave running. Their songs do not count as recent listens of
  their artists, so they do not qualify an artist for New Releases, seed the Deezer lanes or
  shape the AI scout's taste profile; they still count as heard and are never offered. A
  listen and a playlist song are matched by recording MBID when both have one, else by artist
  and title, and a song is left out whenever it was played, not only from that playlist. The list is
  read at each refresh and applied when the counts are read, so a change to the playlist takes
  effect at the next refresh. ListenBrainz's own recommendations, generated playlists and
  similar listeners are computed on its servers from all your listens and cannot be filtered.
- **Preview lookup.** A track with an Apple Music link in MusicBrainz is looked up by its
  iTunes id. Otherwise the iTunes catalogue is searched; the result must have the same artist
  and a close title, and karaoke, tribute, cover, live, remix, re-recorded and similar
  versions are rejected. Results and misses are cached (`SD_PREVIEW_CACHE_DAYS`, `SD_PREVIEW_MISS_DAYS`),
  and requests are throttled to `SD_ITUNES_RATE` per minute. Deezer is an optional fallback.
- **Expired preview links** are looked up again once when the upstream answers 403, 404 or 410.
  That lookup skips the refresh's iTunes queue and gives up after 4 seconds; an upstream that
  sends nothing for 8 seconds is answered with 504.
- **Children's music** is left out, by MusicBrainz genre and by store genre.
- **Holiday music** (Apple genres "Holiday" and "Christmas...", MusicBrainz genres such as
  "christmas music" on the recording or release, and for new releases on the song's
  MusicBrainz work) is left out unless `SD_EXCLUDE_HOLIDAY=false`.
- **Stars and ratings.** Stars are stored here and returned by `getStarred2`; a starred track
  stays in the catalog after it leaves the playlists. Once a starred track turns up in your own
  library, it is unstarred and dropped at the next refresh. A one-star rating puts the track on a blocklist.
  `SD_LISTENBRAINZ_LOVE_ON_STAR=true` also sends a ListenBrainz love (not for a seeded
  playlist's song). Starring, rating or
  scrobbling a track from an earlier week (a client that has not synced yet) works the same
  way. Starring a track that is already starred fires no second hook.
- **Scrobbles.** `scrobble` with `submission=true` (the default) records a play and fires
  `track.played`; `submission=false` is "now playing". The server also counts a track as
  played when the next now-playing report comes after `SD_PLAYED_PERCENT` (50) of the
  preview; see [docs/CLIENTS.md](docs/CLIENTS.md) for what it can and cannot measure.
  Streaming alone is not a play. A played
  track never comes back in a later week, Earlier picks included. Plays are not forwarded to
  ListenBrainz or Last.fm. A seeded playlist's play is kept but does not count as heard, so it
  does not shape your taste.
- **Bought tracks.** With a library server configured, the library is read again every
  `SD_OWNED_SWEEP_MINUTES` (60) and tracks you have since bought leave the current playlists;
  the playlist's `changed` time moves so clients fetch it again. A sweep pages through the
  library with `search3`, 500 songs a request (19 requests for a 9,000-song library).
- **Read-only.** Playlists cannot be created, changed or deleted (error 50), and `download` is
  refused: previews are for streaming only.
- **No empty playlists.** A playlist with no tracks (Earlier picks in the first week, a genre
  that found nothing) is not listed.
- **Stable ids.** Playlist ids and names stay the same from week to week, so pinned rows and
  shortcuts keep working.

## AI review

With `SD_AI_REVIEW=on` (or `"settings": { "SD_AI_REVIEW": "on" }` in `config.json`), each
refresh that rebuilds genre playlists drafts each one `SD_AI_REVIEW_DEPTH` (3) times its size
and sends the drafted tracks to Claude once, before the playlists are published. For each
track it says keep, move (to another genre) or drop, with a one-line reason, and scores its
fit for the playlist from 1 to 10 against the playlist's genres, years, eras and `brief`. It
drops what fits none of your playlists, a cover or karaoke version passed off as the
original, holiday music, a radio standard nearly everyone has heard, a skit or interlude, an
alternate version (remaster, live, session, edit) of a well-known song, and a track that has
the genre tag but misses the playlist's character. Each playlist is then the best fits of its
draft, within its eras and the artist cap. It may search the web for tracks it is unsure
about, up to `SD_AI_MAX_SEARCHES` times. Genre tags are noisy; this catches what the rules
miss, such as a 1980s pop hit tagged "rock" once.

- **What is sent:** artist, title, album, first-release year, length, the genre tags with
  their counts, the rules' decision and the playlist each track was drafted into, and the genre
  definitions, era rules and your playlists (names, genres, years, eras and briefs). Never your
  user name, listening history, library or plays. So the review cannot know which songs you
  play; an alternate version of a song you have heard is left out before it, by the heard
  check, when its title marks the version in brackets or after a dash ("Song (Live)",
  "Song - Remastered 2011").
- **Credential:** the Anthropic SDK's own, `ANTHROPIC_API_KEY` in the environment (or the SDK's
  other sources). It is never read, logged or stored by subsonic-discover, and does not
  belong in `config.json`. Without one, the refresh logs a warning and the rules decide alone.
- **Cost:** one request a refresh; a recording reviewed once for a playlist is not sent again
  (verdicts are kept in the database by recording, playlist, the rules described and the
  model). Changing the genre definitions, the playlists (a brief or an era included) or the
  model asks again for every track. A deeper draft also resolves more previews: about three
  times as many store lookups for the genre playlists at the default depth.
- **Never in the way:** an API error, a refusal or an unusable answer logs a warning, and those
  tracks keep the rules' placement. `status` shows each verdict and its reason next to the
  playlist the rules chose (`lastRefresh.aiReview`); `classify --mbid` shows the cached verdict.

See [docs/PLAYLISTS.md](docs/PLAYLISTS.md#ai-review) for how verdicts are applied.

### Candidate bank

Genre playlists choose from a bank of candidates kept between runs, refilled by
`node dist/cli.js replenish` (also daily at `SD_BANK_HOUR`, and before a refresh when a
bucket is short), giving every short era and genre a turn each round, neediest first, within
`SD_BANK_BUDGET` requests. With `SD_LASTFM_API_KEY` set, its first lane follows Last.fm's
similar tracks and artists from your own top songs and artists, leaving out artists you know
and very popular songs, and bank finds take their genre tags from MusicBrainz and Last.fm
instead of ListenBrainz. See [docs/PLAYLISTS.md](docs/PLAYLISTS.md#candidate-bank).

### AI artist scout

With `SD_AI_SCOUT=on`, each refresh that rebuilds Discover Weekly or a genre playlist sends
Claude the artists among the candidates that are new to you (no listen anywhere in your
history, none in your library), up to `SD_AI_SCOUT_ARTISTS` (30) a refresh. With web search
where it knows an artist too little, it scores each from 1 to 10 for how much you are likely
to enjoy them, with a one-line reason (what they sound like, which of your artists they
resemble, why now). The best new artists move up among the places new artists hold in the
candidate order, and an artist scored under 4 is left out; your known artists keep their
places. It shares `SD_AI_MODEL`, `SD_AI_EFFORT`, `SD_AI_WEB_SEARCH`, `SD_AI_MAX_SEARCHES` and
the credential with the review.

- **What is sent:** a taste profile built from this app's data: your most played artists in
  the last 90 and 365 days with counts (the history walk's counts, playlists in
  `SD_TASTE_EXCLUDE_PLAYLISTS` left out), your most played artists of all time with counts
  (ListenBrainz's all-time artist statistics, the only all-time count the app has; computed by
  ListenBrainz on its own schedule and not filtered by `SD_TASTE_EXCLUDE_PLAYLISTS`), your top
  genres when the genre ranking ran, and artists you played a lot and have dropped. For each
  new artist: a few of its candidate tracks, its genre tags, the lanes that found it and, for
  the Deezer lanes, which of your artists led to it. Never your user name, single listens or
  their times.
- **Cost:** one request a refresh; an artist scored once is not asked about again for 8 weeks
  (scores are kept by artist, model and prompt version). Token use is logged.
- **Never in the way:** any failure logs a warning and the candidates keep the rules' order.
  `status` lists each score and reason (`lastRefresh.aiScout`).

### Energy order

With `SD_AI_ENERGY_ORDER=on`, every playlist a refresh rebuilds is ordered from its most
exciting track to its calmest. Which tracks are in a playlist does not change (affinity, the
scout and the rules decide that); only their order within it moves. A playlist definition
keeps its built order with `"energyOrder": false`.

Energy is Claude's rating of each song from 1 (calmest) to 10 (most exciting): one request a
refresh for the songs not rated before (artist, title and store genre; no web search, low
effort, the `SD_AI_MODEL` model), kept in the database by recording for good. Deezer's BPM was
measured first and set aside: it covered under half of 60 real playlist tracks and misread
ballads, its loudness follows a record's era more than its energy, and the server image has no
audio decoder to analyse previews. A track without a rating keeps its place, a playlist with
fewer than half its tracks rated keeps its order, and any failure leaves every order as built.

## Playlist covers

Playlist covers are drawn from a template: an SVG file with placeholders, a small JSON manifest
and its fonts. Three are built in; `duotone` is the default.

![The duotone, sleeve and mosaic templates for six sample playlists](docs/covers/contact-sheet.png)

From the top: `duotone`, `sleeve`, `mosaic`, drawn with generated sample art
(`npm run covers:preview`). Each template has a compact layout for the sizes a phone shows in a
list (up to 200 px), without the small type:

![Duotone at 320 and 112 pixels](docs/covers/duotone.png)

Choose a template with `SD_COVER_TEMPLATE`, or per playlist in `config.json`:

```json
{
  "covers": {
    "default": "sleeve",
    "playlists": {
      "discover-rock": { "template": "mosaic" },
      "discover-weekly": { "color": "#2B4C9B" }
    }
  }
}
```

Your own templates go in `/data/templates/<name>/` and are used by name; a folder there with a
built-in name replaces the built-in. A template that fails to load is logged with the file and
key at fault, and the built-in `duotone` is used instead. Try one without a catalog:

```sh
node dist/cli.js cover --sample --template /data/templates/mine --size 600 --out mine.png
```

[docs/COVERS.md](docs/COVERS.md) describes the manifest, the placeholders, photo treatments,
text fitting and size variants, with a worked example.

## Hooks

Hooks call an HTTP endpoint when something happens. Events:

| Event               | When                                  |
| ------------------- | ------------------------------------- |
| `track.starred`     | a track is starred                    |
| `track.unstarred`   | a star is removed                     |
| `track.rated`       | a track is rated (`rating` is 0 to 5) |
| `track.played`      | a scrobble with `submission=true`     |
| `track.nowplaying`  | a scrobble with `submission=false`    |
| `refresh.completed` | a refresh committed a new catalog     |

The quickest setup is an environment variable:

- `SD_WISHLIST_URL=http://wishlist:8080` posts `{"artist","title","heard_at"}` to
  `http://wishlist:8080/api/want` when a track is starred, and `{"artist","title"}` to
  `http://wishlist:8080/api/unwant` when the star is removed (the `navidrome-wishlist`
  preset).
- `SD_HOOK_STARRED_URL=https://example.com/hook` posts the full event JSON on star.

For anything else, list hooks in `/data/config.json`:

```json
{
  "hooks": [
    {
      "name": "wishlist",
      "preset": "navidrome-wishlist",
      "url": "http://wishlist:8080"
    },
    {
      "name": "notify",
      "events": ["track.starred"],
      "url": "https://ntfy.example.com/music",
      "headers": { "Authorization": "Bearer ${NTFY_TOKEN}" },
      "body": { "message": "Starred {{artist}} - {{title}}", "link": "{{apple_url}}" },
      "secretEnv": "NOTIFY_SECRET"
    }
  ]
}
```

Deliveries go through a SQLite outbox: the API answers at once, and failed deliveries are
retried with exponential backoff (30 s doubling to 1 h, `SD_HOOK_MAX_ATTEMPTS` tries). 5xx,
408 and 429 are retried; other 4xx are not. List deliveries with
`node dist/cli.js deliveries [--failed]` or `GET /admin/deliveries`.

Full reference, including every template placeholder and the signature format:
[docs/HOOKS.md](docs/HOOKS.md).

## Configuration

Settings come from `SD_` environment variables and, optionally, `/data/config.json`
(`SD_CONFIG_FILE`). Environment variables win. Everything is validated at start; an unknown
`SD_` variable or a bad value stops the server with a message naming the key. Check a setup
with `node dist/cli.js check-config`. [`.env.example`](.env.example) lists every variable.

| Variable                                                                                                                   | Default                | Meaning                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SD_USER`, `SD_PASSWORD`                                                                                                   |                        | Login for your client. Required unless `config.json` has `users`.                                                                                                                                                                                     |
| `SD_API_KEY`                                                                                                               |                        | OpenSubsonic API key that logs in as `SD_USER`.                                                                                                                                                                                                       |
| `SD_LISTENBRAINZ_USER`                                                                                                     |                        | Whose history drives the playlists. Required for refreshes; fixed playlists build without it.                                                                                                                                                         |
| `SD_LISTENBRAINZ_TOKEN`                                                                                                    |                        | Optional user token; improves artist top tracks, needed for love-on-star.                                                                                                                                                                             |
| `SD_LISTENBRAINZ_LOVE_ON_STAR`                                                                                             | `false`                | Send a ListenBrainz love on star.                                                                                                                                                                                                                     |
| `SD_HISTORY_WALK`                                                                                                          | `true`                 | Index your whole listen history.                                                                                                                                                                                                                      |
| `SD_LIBRARY_URL`, `SD_LIBRARY_USER`, `SD_LIBRARY_PASSWORD`                                                                 |                        | Your own Subsonic server; its songs are never offered.                                                                                                                                                                                                |
| `SD_TASTE_EXCLUDE_PLAYLISTS`                                                                                               |                        | Playlists on your library server (comma-separated names) whose songs are left out of taste; see below.                                                                                                                                                |
| `SD_REFRESH_DAY`                                                                                                           | `mon`                  | `mon`..`sun`, `0`..`6` (0 is Sunday) or `daily`; playlists without their own `refresh` follow it.                                                                                                                                                     |
| `SD_REFRESH_HOUR`                                                                                                          | `5`                    | Hour of the refresh, local time (`TZ`); also a playlist `refresh` with no `hour`.                                                                                                                                                                     |
| `SD_REFRESH_ON_START`                                                                                                      | `true`                 | Refresh at start when there is no catalog or a schedule's run was missed.                                                                                                                                                                             |
| `SD_RECOMMENDATIONS`                                                                                                       | from playlists         | ListenBrainz recommendations read (up to 1000); 5 per playlist place.                                                                                                                                                                                 |
| `SD_PEERS`                                                                                                                 | from playlists         | Similar users whose month's top recordings are lanes (up to 25).                                                                                                                                                                                      |
| `SD_PEER_TRACKS`                                                                                                           | from playlists         | Top recordings read per similar user.                                                                                                                                                                                                                 |
| `SD_SIMILARITY_SEEDS`                                                                                                      | from playlists         | Your recordings that seed the similar-recordings lane.                                                                                                                                                                                                |
| `SD_AI_REVIEW`                                                                                                             | `off`                  | `on`: Claude checks the genre playlists before each refresh commits them (see [AI review](#ai-review)). Needs an Anthropic credential.                                                                                                                |
| `SD_AI_MODEL`                                                                                                              | `claude-opus-5-5`      | The model for the AI review, scout and energy order.                                                                                                                                                                                                  |
| `SD_AI_WEB_SEARCH`                                                                                                         | `on`                   | Whether the review and scout may search the web when unsure.                                                                                                                                                                                          |
| `SD_AI_MAX_SEARCHES`                                                                                                       | `20`                   | Searches per review or scout request at most (0: none).                                                                                                                                                                                               |
| `SD_AI_EFFORT`                                                                                                             | `medium`               | `low`, `medium`, `high`, `xhigh` or `max`: thought for the review and scout.                                                                                                                                                                          |
| `SD_BANK`                                                                                                                  | `on`                   | The candidate bank for genre playlists (see [Candidate bank](docs/PLAYLISTS.md#candidate-bank)); `off` draws from the weekly gather alone; a seeded playlist needs it on.                                                                             |
| `SD_BANK_DAYS`                                                                                                             | `90`                   | Days a candidate stays banked after it was first found (7 to 730).                                                                                                                                                                                    |
| `SD_BANK_BUDGET`                                                                                                           | `1500`                 | Outside requests one replenish run may make at most.                                                                                                                                                                                                  |
| `SD_BANK_HOUR`                                                                                                             | unset                  | Hour (0 to 23) the replenisher runs each day on its own; unset: before a refresh and by hand only.                                                                                                                                                    |
| `SD_BANK_BEFORE_REFRESH`                                                                                                   | `on`                   | A refresh replenishes first when a bucket is under its target.                                                                                                                                                                                        |
| `SD_AI_PROPOSE`                                                                                                            | `off`                  | `on`: Claude proposes artists for a bucket the lanes cannot fill; every proposal is checked before it is banked.                                                                                                                                      |
| `SD_AI_PROPOSE_ARTISTS`                                                                                                    | `15`                   | Artists asked for per bucket (1 to 50).                                                                                                                                                                                                               |
| `SD_LASTFM_API_KEY`                                                                                                        | unset                  | A Last.fm API key, from the environment only (refused in `config.json`). Turns on the bank's `lastfm` lane, run first, and takes bank finds' genre tags from MusicBrainz and Last.fm instead of ListenBrainz. No Last.fm account or username is used. |
| `SD_LASTFM_SKIP_KNOWN`                                                                                                     | `on`                   | The `lastfm` lane leaves out artists you have listened to (not for a seeded playlist).                                                                                                                                                                |
| `SD_LASTFM_MAX_PLAYCOUNT`                                                                                                  | `5000000`              | The `lastfm` lane leaves out songs with more Last.fm plays than this, so it leans to lesser-known music (0: keep all).                                                                                                                                |
| `SD_AI_REVIEW_DEPTH`                                                                                                       | `3`                    | 1 to 5: times its size each genre playlist is drafted for the review to pick the best fits from.                                                                                                                                                      |
| `SD_AI_SCOUT`                                                                                                              | `off`                  | `on`: Claude scores the candidates' new artists against your taste (see [AI artist scout](#ai-artist-scout)). Shares the AI settings.                                                                                                                 |
| `SD_AI_SCOUT_ARTISTS`                                                                                                      | `30`                   | New artists the scout researches per refresh at most.                                                                                                                                                                                                 |
| `SD_AI_ENERGY_ORDER`                                                                                                       | `off`                  | `on`: each rebuilt playlist runs from its most exciting track to its calmest (see [Energy order](#energy-order)).                                                                                                                                     |
| `SD_PLAYED_PERCENT`                                                                                                        | `50`                   | Share of a preview, 0 to 100, played before the next start to count it.                                                                                                                                                                               |
| `SD_OFFER_WINDOW_DAYS`                                                                                                     | `6`                    | Days a first offer may repeat (a rebuild that week); later, never again.                                                                                                                                                                              |
| `SD_OWNED_SWEEP_MINUTES`                                                                                                   | `60`                   | Minutes between library reads that drop bought tracks; `0` turns it off.                                                                                                                                                                              |
| `SD_PLAYLIST_SIZE`                                                                                                         | `30`                   | Tracks in Discover Weekly.                                                                                                                                                                                                                            |
| `SD_MAX_PER_ARTIST`                                                                                                        | `2`                    | Most tracks per artist in a playlist.                                                                                                                                                                                                                 |
| `SD_GENRE_MODE`                                                                                                            | `auto`                 | `auto`, `list` (the `genres` list in `config.json`) or `off`; see `playlists`.                                                                                                                                                                        |
| `SD_GENRE_PLAYLISTS`                                                                                                       | `4`                    | How many top genres in `auto` mode.                                                                                                                                                                                                                   |
| `SD_GENRE_MIN_TRACKS`                                                                                                      | `15`                   | Fewest tracks a genre playlist needs to be published (default for each).                                                                                                                                                                              |
| `SD_GENRE_PLAYLIST_SIZE`                                                                                                   | `20`                   | Tracks per genre playlist (default for each).                                                                                                                                                                                                         |
| `SD_EXPLORATION_PLAYLIST`                                                                                                  | `true`                 | Mirror ListenBrainz's Weekly Exploration.                                                                                                                                                                                                             |
| `SD_EARLIER_PICKS`                                                                                                         | `10`                   | Size of Earlier picks; `0` disables it.                                                                                                                                                                                                               |
| `SD_ITUNES_COUNTRY`                                                                                                        | `us`                   | iTunes store front for searches.                                                                                                                                                                                                                      |
| `SD_ITUNES_RATE`                                                                                                           | `20`                   | iTunes requests per minute.                                                                                                                                                                                                                           |
| `SD_PREVIEW_DEEZER`                                                                                                        | `false`                | Fall back to Deezer previews; a track a Deezer lane found is looked up on Deezer first.                                                                                                                                                               |
| `SD_DEEZER_LANE`                                                                                                           | `false`                | Add the Deezer lanes (artist radio and related new artists, seeded by your last year's listening, and per genre playlist by your top artists in it; needs `SD_HISTORY_WALK`).                                                                         |
| `SD_EXCLUDE_HOLIDAY`                                                                                                       | `true`                 | Leave out Christmas and holiday music.                                                                                                                                                                                                                |
| `SD_PREVIEW_CACHE_DAYS`                                                                                                    | `30`                   | Days a found preview stays cached.                                                                                                                                                                                                                    |
| `SD_PREVIEW_MISS_DAYS`                                                                                                     | `7`                    | Days a miss stays cached.                                                                                                                                                                                                                             |
| `SD_BADGE`                                                                                                                 | `true`                 | Draw the preview badge (a corner tab reading "30s") on cover art.                                                                                                                                                                                     |
| `SD_BADGE_POSITION`                                                                                                        | `bottom-left`          | `top-left`, `top-right`, `bottom-left` or `bottom-right`.                                                                                                                                                                                             |
| `SD_COVER_CACHE_MB`                                                                                                        | `200`                  | Disk cap for rendered covers.                                                                                                                                                                                                                         |
| `SD_COVER_TEMPLATE`                                                                                                        | `duotone`              | Playlist cover template, or `none` for a plain mosaic.                                                                                                                                                                                                |
| `SD_HOOK_STARRED_URL`                                                                                                      |                        | Post the event JSON here on star.                                                                                                                                                                                                                     |
| `SD_WISHLIST_URL`                                                                                                          |                        | Navidrome wishlist base URL; `/api/want` on star, `/api/unwant` on unstar.                                                                                                                                                                            |
| `SD_HOOK_MAX_ATTEMPTS`                                                                                                     | `8`                    | Attempts before a delivery is marked failed.                                                                                                                                                                                                          |
| `SD_HOOK_RETENTION_DAYS`                                                                                                   | `30`                   | Days delivered rows are kept; the newest 1000 failed rows are kept.                                                                                                                                                                                   |
| `SD_ADMIN_TOKEN`                                                                                                           |                        | Enables `/admin/*` with this bearer token.                                                                                                                                                                                                            |
| `SD_HOST`                                                                                                                  | `0.0.0.0`              | Listen address.                                                                                                                                                                                                                                       |
| `SD_PORT`                                                                                                                  | `4534`                 | Listen port.                                                                                                                                                                                                                                          |
| `SD_DATA_DIR`                                                                                                              | `/data`, else `./data` | Database, caches and `config.json`.                                                                                                                                                                                                                   |
| `SD_CONFIG_FILE`                                                                                                           | `<data>/config.json`   | JSON config file.                                                                                                                                                                                                                                     |
| `SD_LOG_LEVEL`                                                                                                             | `info`                 | `error`, `warn`, `info` (one line per API call) or `debug`.                                                                                                                                                                                           |
| `SD_LISTENBRAINZ_API`, `SD_LISTENBRAINZ_LABS_API`, `SD_MUSICBRAINZ_API`, `SD_ITUNES_API`, `SD_DEEZER_API`, `SD_LASTFM_API` | public endpoints       | Upstream base URLs, for mirrors and tests.                                                                                                                                                                                                            |

`config.json` accepts seven keys: `users`, `genres`, `genreDefinitions`, `playlists`, `hooks`,
`settings` and `covers` (described under [Playlist covers](#playlist-covers)):

```json
{
  "users": [
    { "username": "listener", "password": "change-me", "apiKey": "optional-key" },
    { "username": "partner", "password": "also-change-me" }
  ],
  "genres": ["Jazz", "Electronic", "Folk"],
  "hooks": [],
  "settings": { "SD_PLAYLIST_SIZE": "40" }
}
```

All users share one catalog, built from `SD_LISTENBRAINZ_USER`. Stars are per user.

Genre playlists are data too. `genreDefinitions` adds to or replaces the shipped genres
(`genres/default.json`: Hard Rock, Classic Rock, Metal, Punk, Hip Hop, Electronic, R&B and
Soul, Jazz, Blues, Country, Folk, Classical, Reggae, Latin, Soundtrack, Indie, Rock, Pop and
World), and `playlists` says which playlists to build:

```json
{
  "genreDefinitions": [
    { "name": "Shoegaze", "tags": ["shoegaze", "dream pop"], "before": "Indie" }
  ],
  "playlists": [
    { "genre": "Classic Rock" },
    {
      "name": "Seventies Rock",
      "genres": ["Classic Rock", "Rock"],
      "years": { "from": 1970, "to": 1979 }
    },
    { "auto": "topGenres", "count": 3 }
  ]
}
```

`{ "newReleases": {} }` adds a playlist of the last week's releases from artists you listen to
now (5 or more listens in the last year, up to 50 tracks, 2 per artist); a thin week is filled
with this year's earlier releases you have not heard.
`{ "name": "Oldies", "fixed": [{ "artist": "The Penguins", "title": "Earth Angel" }] }` is a
fixed playlist of exactly those songs, in that order, and builds without a ListenBrainz user. A `genres` list of names (one playlist each, as with
`SD_GENRE_MODE=list`) still works.
[docs/PLAYLISTS.md](docs/PLAYLISTS.md) explains how a track finds its genre, lists the shipped
genres and their tags, and shows how to check a definition with `node dist/cli.js classify`.

### Admin endpoints

With `SD_ADMIN_TOKEN` set (send `Authorization: Bearer <token>`):

| Endpoint                                       |                                                |
| ---------------------------------------------- | ---------------------------------------------- |
| `GET /admin/status`                            | last refresh, playlists, schedule, hook counts |
| `POST /admin/refresh`                          | start a refresh (202; 409 when one is running) |
| `GET /admin/deliveries?status=failed&limit=50` | hook deliveries, newest first                  |

`GET /healthz` needs no token and answers `{"status": "ok", "version": ..., "songs": ...}`.

## Previews and terms

Previews and artwork come from the
[iTunes Search API](https://performance-partners.apple.com/search-api). Apple allows its
previews to be used to promote the sale of the music, and its
[terms](https://www.apple.com/legal/internet-services/itunes/) and the
[Apple Services Performance Partners](https://performance-partners.apple.com/resources) guidance
apply to you when you run this. subsonic-discover streams previews only as 30 second clips,
never offers them for download, links each song to its Apple Music page (the song's comment
field) and does not use Apple logos. Run it for yourself, not as a public service. The optional
Deezer fallback is subject to Deezer's API terms.

## Privacy

- The server talks to ListenBrainz, MusicBrainz and the iTunes Search API (and Deezer, if
  enabled). Requests carry a generic user agent,
  `subsonic-discover/<version> (+https://github.com/312-dev/subsonic-discover)`, and no
  personal data beyond your ListenBrainz user name in ListenBrainz URLs.
- Your ListenBrainz token, if set, is sent only to ListenBrainz.
- Credentials never appear in request logs (`u`, `p`, `t`, `s`, `apiKey`, `token` are
  redacted).
- Audio and artwork are fetched only from Apple's hosts (`*.itunes.apple.com`,
  `*.mzstatic.com`), Deezer's CDN (`*.dzcdn.net`) when its fallback is on, and the hosts of any
  `SD_*_API` override. Redirects to other hosts are refused.
- Everything stored (history index, stars, plays, caches) stays in `/data`.

## Troubleshooting

| Symptom                                            | Check                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client cannot connect or log in                    | Each API call logs one line at `info`, for example `http: getPlaylists status=200 ms=3 code=40`; `code=40` is a wrong password.                                                                                                                                                                                  |
| Container restarts with "not writable by uid 1000" | A host folder mounted at `/data` belongs to root. Run `sudo chown -R 1000:1000 <folder>` or use a named volume.                                                                                                                                                                                                  |
| Empty library after setup                          | The `start-up refresh:` line in `docker logs subsonic-discover` says whether the first refresh started, when it is scheduled, or why it was skipped. The first run takes several minutes.                                                                                                                        |
| `SD_LISTENBRAINZ_USER is not set`                  | Set it; refreshes need a ListenBrainz user, except for fixed playlists, which build without one.                                                                                                                                                                                                                 |
| "returned an HTML page instead of JSON" in the log | ListenBrainz or MusicBrainz put a bot check or maintenance page in front of its API. Requests wait 15 s, 30 s, 60 s and 2 min and try again; nothing tries to get past the check. If the refresh still fails, it is retried after 5, 15, 30 and 60 minutes, then hourly (`/admin/status` shows `refresh.retry`). |
| "start-up refresh: scheduled for ..." in the log   | A container stopped mid-refresh (for example `docker rm -f`) left its refresh lock on the volume. It expires within two minutes and the refresh starts then on its own.                                                                                                                                          |
| "refresh will be retried at ..." in the log        | The sources failed (an outage); the previous playlists stay until a retry commits. `POST /admin/refresh` tries at once.                                                                                                                                                                                          |
| Server exits at start with "configuration error"   | The message names the key; `node dist/cli.js check-config` repeats the check.                                                                                                                                                                                                                                    |
| Fewer genre playlists than expected                | A genre needs `SD_GENRE_MIN_TRACKS` playable tracks; lower it, or set `minTracks` on its playlist.                                                                                                                                                                                                               |
| "ListenBrainz popularity needs a token" in the log | Artist top tracks come from an iTunes artist search instead. Set `SD_LISTENBRAINZ_TOKEN` to use ListenBrainz's data.                                                                                                                                                                                             |
| Client does not pick up the new week               | Make sure periodic sync is on; the song count changes on every refresh.                                                                                                                                                                                                                                          |
| Playback fails for one track                       | Its preview link expired and a fresh lookup found nothing; the log says which. A track is not offered again in a later week, so it does not come back.                                                                                                                                                           |
| Hook not called                                    | `node dist/cli.js deliveries --failed` shows the status and error of each attempt.                                                                                                                                                                                                                               |
| Wrong refresh time                                 | Set `TZ`, for example `TZ=Europe/Berlin`.                                                                                                                                                                                                                                                                        |

## Development

```sh
npm ci
npm test            # unit and integration tests, no network
npm run lint        # eslint and prettier
npm run typecheck
npm run build       # dist/
npm run dev         # run the server from source
npm run smoke -- <listenbrainz-user> [data-dir]   # one real refresh against live services
```

Node 22.18 or newer runs the TypeScript sources directly. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License and credits

GPL-3.0-or-later; see [LICENSE](LICENSE).

The discovery engine began in a fork of [Feishin](https://github.com/jeffvli/feishin), where it
ran inside the player, and was rebuilt here as a standalone server.

Thanks to [ListenBrainz](https://listenbrainz.org) and [MusicBrainz](https://musicbrainz.org)
(MetaBrainz Foundation) for open listening data and metadata, and to Apple for the iTunes
Search API.
