# Client notes

subsonic-discover implements Subsonic API 1.16.1 with the OpenSubsonic extensions `formPost`,
`apiKeyAuthentication` and `subsonicDiscover` (see
[Detecting subsonic-discover](#detecting-subsonic-discover)). It looks like a small, read-only music server: one music folder,
albums and artists derived from the current playlists, and the playlists themselves.

## What clients see

- **Songs**: every track in the current playlists plus every starred track. Each song is 30
  seconds, `m4a` (`audio/mp4`, 256 kbps as reported), with the Apple Music link in `comment`,
  the recording MBID in `musicBrainzId` and ISRCs in `isrc` where known.
- **Albums and artists** are built from those songs, so most albums hold one or two tracks.
- **Playlists** are read-only and owned by the logged-in user. Their ids never change:
  `pl-discover-weekly`, `pl-discover-<genre>`, `pl-weekly-exploration`, `pl-earlier-picks`.
  Each playlist's `comment` (in `getPlaylists` and `getPlaylist`) says what it is and ends
  with when it resets, such as "Updates every Friday.". The API defines `comment` as the
  playlist's description; where a client shows it, if at all, is up to the client.
- **Cover art** for songs, albums and artists carries the preview badge unless
  `SD_BADGE=false`. Playlist covers are drawn from a cover template (see
  [COVERS.md](COVERS.md)); with `SD_COVER_TEMPLATE=none` they are a 2x2 mosaic with the badge.
  Covers honour the `size` parameter (1200 when none is given, never larger than the store
  art); up to 200 px a template uses its compact layout. Every `coverArt` id carries a version
  suffix (`tr-1001_5b0e77d2`), so clients refetch a cover when its picture changes.
- **Not supported**: writing playlists, downloads, transcoding options (previews are relayed as
  they are), podcasts, internet radio, bookmarks, play queues (accepted and empty) and
  lyrics (empty).

## Detecting subsonic-discover

`getOpenSubsonicExtensions` lists `{ "name": "subsonicDiscover", "versions": [1] }`. It
answers without a login, as the OpenSubsonic spec requires, so a client can check before it
asks for credentials. Every response carries `"openSubsonic": true`, `"type": "subsonic-discover"` and
`serverVersion` (this release's version). A client that sees the extension knows it is
talking to a preview-only discovery source, not a music library, and should:

- keep it out of its library, search and shuffle (all songs, random albums, mixes), so
  previews never mix with music the user owns;
- show its playlists on a Discover page (or the client's equivalent) instead;
- not treat its catalogue as a library or cache it for offline use: songs, albums and
  artists come only from the current playlists, and change at every refresh;
- expect every song to be a 30 second preview.

Version 1 of the extension promises exactly that, and nothing more.

## Symfonium

The integration test replays the calls Symfonium makes on first sync (ping, extensions,
folders, genres, paged `search3`, playlists, starred, bookmarks, artist and album info), then
stream, scrobble and star. Setup steps are in the README. Notes:

- Symfonium decides whether to resync by comparing the song count and fetching the last song
  (`search3` with `songOffset` set to count - 1). Every refresh changes the song count, so the
  change is always noticed.
- The Source filter hides a provider from library views, search and shuffle. Playlists opened
  from a Home row and playlist children in Android Auto are not filtered, so hiding this
  provider keeps previews out of the library while the Discover playlists stay playable.
- Ratings: one star blocks the track. Symfonium sends `setRating` for star ratings, and
  `star`/`unstar` for the heart.
- **What counts as listened.** A played track is treated as heard and never comes back in a
  later week's playlists, Earlier picks included. The server decides "played" itself:
  - a client's played report (`scrobble` with `submission=true`) always counts;
  - otherwise the server times each track from its now-playing report (`submission=false`) to
    the next now-playing report from the same user and client (the `c` parameter), and counts
    it when that reaches `SD_PLAYED_PERCENT` (default 50) of the 30 second preview. `0` counts
    every start; `100` only a track played to its end.
  - Stream requests never count: Symfonium fetches the next track's audio ahead of time.
- **What the server cannot see.** Symfonium sends nothing on pause, resume, stop, seek or when
  the app is closed, and a skip back that restarts the same track sends no new now-playing
  report (measured on 16.0.0B8). So a pause counts as listening; a gap between two starts
  longer than the preview plus a minute is not counted (it may be a stop and a later
  session); and the last track of a session, which no later start closes, counts only by the
  client's own played report.
- Symfonium's own played report is sent when the track changes or ends, if it played for at
  least "Min. play percentage before marking as played" (Settings, Playback, Mixes, progress
  and history): 95% by default, 20% at least. The server's measurement makes that setting
  matter only for the last track of a session.

## Feishin

Add a "Subsonic" server (or "OpenSubsonic") with the URL and credentials. Feishin reads
playlists with `getPlaylists` and `getPlaylist` and streams with `stream`. Starring sends
`star`, which fires hooks.

## DSub, Substreamer, play:Sub and others

Any client that supports Subsonic token authentication (`t` and `s`) or plain passwords works.
Clients that rely on `getIndexes` and `getMusicDirectory` (folder browsing) see one folder with
an entry per artist.

## Authentication

| Scheme   | Parameters                                  |
| -------- | ------------------------------------------- |
| Password | `u`, `p` (plain or `enc:` followed by hex)  |
| Token    | `u`, `t` = md5(password + salt), `s` = salt |
| API key  | `apiKey` alone (OpenSubsonic)               |

All comparisons are constant-time. Wrong credentials answer error 40, a missing parameter 10,
an unknown API key 44, and an API key combined with `u`/`p`/`t` 43. Every method needs a login
except `getOpenSubsonicExtensions`, which the OpenSubsonic spec makes public: it answers
without credentials, and does not check any that are sent.

## Error codes

| Code | When                                                  |
| ---- | ----------------------------------------------------- |
| 0    | unexpected server error                               |
| 10   | a required parameter is missing                       |
| 40   | wrong username or password                            |
| 43   | conflicting authentication mechanisms                 |
| 44   | invalid API key                                       |
| 50   | not allowed: playlist writes, `download`              |
| 70   | not found, or a method this server does not implement |
