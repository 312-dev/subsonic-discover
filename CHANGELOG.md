# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-08

First release.

### Added

- Weekly refresh from ListenBrainz: recommendations, Weekly Jams, Weekly Exploration, similar
  recordings and artists, peers, fresh releases; full listen history index; optional library
  index from your own Subsonic server.
- Playlists: Discover Weekly, genre playlists (`auto` or `list`), Weekly Exploration, Earlier
  picks. Tracks are never offered twice, and every refresh changes the song count so clients
  that compare it resync.
- iTunes preview lookup by Apple Music id or search with version rejection, cached, rate
  limited; optional Deezer fallback.
- Subsonic API 1.16.1 with OpenSubsonic `formPost` and `apiKeyAuthentication`; JSON and XML;
  password, token and API key auth.
- Stream relay with Range support and one re-lookup of expired preview links.
- Cover art with a PREVIEW badge and playlist mosaics, cached on disk.
- Hooks for star, unstar, rating, play, now playing and refresh, with the
  `navidrome-wishlist` and `generic-json` presets, a SQLite outbox with backoff and HMAC
  signatures.
- `/healthz`, token-protected `/admin/status`, `/admin/refresh` and `/admin/deliveries`; CLI
  with `refresh`, `status`, `deliveries` and `check-config`.
- Docker image for linux/amd64 and linux/arm64.

[0.1.0]: https://github.com/312-dev/subsonic-discover/releases/tag/v0.1.0
