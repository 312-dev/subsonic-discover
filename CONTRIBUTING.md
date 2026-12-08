# Contributing

Bug reports, fixes and small features are welcome. For anything larger, open an issue first so
we can agree on the approach.

## Setup

Node.js 22.18 or newer (the sources are TypeScript run directly by Node).

```sh
npm ci
npm test
npm run lint
npm run typecheck
npm run build
```

`npm run dev` starts the server from source with your `SD_` environment. `npm run smoke --
<listenbrainz-user>` runs one real refresh against the live services into `data/smoke` and
prints the playlists; please keep its request volume in mind and do not run it in a loop.

## Guidelines

- Keep dependencies minimal. The runtime uses Node built-ins (`node:http`, `fetch`,
  `node:sqlite`) and sharp; new dependencies need a good reason.
- Tests use `node:test` and run offline. `test/helpers/fake-world.ts` serves fake ListenBrainz,
  MusicBrainz, iTunes, audio and hook endpoints; extend it rather than calling real services.
- A bug fix comes with a test that fails without it.
- Comments describe what the code does now and why. Update the README and the files in `docs/`
  when behaviour, settings or endpoints change; `test/config.test.ts` checks that
  `.env.example` lists every variable.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/)
  (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), in the imperative.

## Releases

Bump the version in `package.json` and `src/version.ts` (a test checks they match), add a
`CHANGELOG.md` entry, then tag `vX.Y.Z`. The release workflow builds and pushes the multi-arch
image to `ghcr.io/312-dev/subsonic-discover`.

## License

By contributing you agree that your work is licensed under GPL-3.0-or-later.
