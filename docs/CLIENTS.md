# Client notes

subsonic-discover implements Subsonic API 1.16.1 with the OpenSubsonic extensions `formPost`
and `apiKeyAuthentication`. It looks like a small, read-only music server: one music folder,
albums and artists derived from the current playlists, and the playlists themselves.

## What clients see

- **Songs**: every track in the current playlists plus every starred track. Each song is 30
  seconds, `m4a` (`audio/mp4`, 256 kbps as reported), with the Apple Music link in `comment`,
  the recording MBID in `musicBrainzId` and ISRCs in `isrc` where known.
- **Albums and artists** are built from those songs, so most albums hold one or two tracks.
- **Playlists** are read-only and owned by the logged-in user. Their ids never change:
  `pl-discover-weekly`, `pl-discover-<genre>`, `pl-weekly-exploration`, `pl-earlier-picks`.
- **Cover art** for songs, albums and artists carries the preview badge unless
  `SD_BADGE=false`. Playlist covers are drawn from a cover template (see
  [COVERS.md](COVERS.md)); with `SD_COVER_TEMPLATE=none` they are a 2x2 mosaic with the badge.
  Covers honour the `size` parameter (1200 when none is given, never larger than the store
  art); up to 200 px a template uses its compact layout. Every `coverArt` id carries a version
  suffix (`tr-1001_5b0e77d2`), so clients refetch a cover when its picture changes.
- **Not supported**: writing playlists, downloads, transcoding options (previews are relayed as
  they are), podcasts, internet radio, bookmarks, play queues (accepted and empty) and
  lyrics (empty).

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
- A played report (`scrobble` with `submission=true`) counts as a listen: the track is treated
  as heard and never comes back in a later week's playlists, Earlier picks included. A
  now-playing report and a stream request do not count; Symfonium fetches the next track's
  audio ahead of time, so a stream says nothing about listening.
- Symfonium sends the played report when the track changes or ends, and only when it played
  for at least "Min. play percentage before marking as played" (Settings, Playback, Mixes,
  progress and history). The default is 95%, about 28 s of a 30 second preview. The lowest
  value is 20%, 6 seconds; set it there to count a short listen. Measured on 16.0.0B8.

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
an unknown API key 44, and an API key combined with `u`/`p`/`t` 43.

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
