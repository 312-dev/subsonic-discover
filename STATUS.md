# Status

## Done

- Engine, preview resolver, refresh job, scheduler, hooks outbox, Subsonic API, stream relay,
  cover art with badge, CLI, smoke script.
- Tests: unit tests plus an integration test against local fakes (`npm test`).
- Dockerfile, compose example, CI, release workflow, Dependabot, `.env.example`.

## In progress

- Live smoke run for `gca` (`npm run smoke -- gca data/smoke`).
- Docker build and run check.

## Next

- README, docs/ARCHITECTURE.md, docs/HOOKS.md, docs/CLIENTS.md, CONTRIBUTING, CHANGELOG,
  SECURITY, LICENSE.
- Run the built server against real services: stream a preview (size, ffprobe), star a track
  and see the hook delivery.
- Delete `docs/prototype/` (untracked), final greps.

## Known issues

- ListenBrainz's popularity endpoint returns 401 without a user token; artist top tracks fall
  back to an iTunes artist search.

## How to resume

`npm ci && npm test`, then pick up the first item under Next.
