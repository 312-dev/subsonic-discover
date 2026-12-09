# Hooks reference

A hook sends an HTTP request when an event happens. Hooks are configured with environment
variable shortcuts or in the `hooks` list of `config.json`.

## Events

| Event               | Fired by                                        | `track` | Extra fields |
| ------------------- | ----------------------------------------------- | ------- | ------------ |
| `track.starred`     | `star` with a song id                           | yes     |              |
| `track.unstarred`   | `unstar` with a song id                         | yes     |              |
| `track.rated`       | `setRating`                                     | yes     | `rating`     |
| `track.played`      | `scrobble` with `submission=true` (the default) | yes     |              |
| `track.nowplaying`  | `scrobble` with `submission=false`              | yes     |              |
| `refresh.completed` | a refresh committing a new catalog              | no      | `refresh`    |

Starring an album or artist id stores the star but fires no hook.

## Event JSON

The `generic-json` preset (and any hook without a `body`) sends the event as is:

```json
{
  "event": "track.starred",
  "timestamp": 1765000000,
  "user": "listener",
  "track": {
    "id": "tr-1440857781",
    "artist": "Big Thief",
    "title": "Simulation Swarm",
    "album": "Dragon New Warm Mountain I Believe in You",
    "isrc": "USUYG1418432",
    "musicbrainz_id": "6f6a0d5b-0000-0000-0000-000000000000",
    "apple_url": "https://music.apple.com/us/album/simulation-swarm/1600000000?i=1600000001",
    "apple_track_id": "1600000001",
    "genre": "Alternative",
    "playlist": "Discover Weekly"
  }
}
```

`timestamp` is in seconds since the epoch. Fields with no value are `null`. `playlist` is the
first current playlist that holds the track. `refresh.completed` carries
`"refresh": {"songCount": 214, "playlists": [{"name": "Discover Weekly", "count": 30}]}`.

## Configuration

```json
{
  "hooks": [
    {
      "name": "notify",
      "events": ["track.starred", "track.rated"],
      "url": "https://example.com/hooks/music",
      "method": "POST",
      "headers": { "Authorization": "Bearer ${MY_HOOK_TOKEN}" },
      "body": { "text": "{{user}} starred {{artist}} - {{title}}", "rating": "{{rating}}" },
      "timeout": 10,
      "secretEnv": "MY_HOOK_SECRET"
    }
  ]
}
```

| Key         | Required                         | Default        | Meaning                                                                                                                                                                          |
| ----------- | -------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`      | no                               | `hook-<n>`     | Shown in logs and the delivery list. Must be unique.                                                                                                                             |
| `events`    | yes, unless the preset sets them |                | Events to send.                                                                                                                                                                  |
| `url`       | yes                              |                | Target URL. For `navidrome-wishlist`, the server's base URL.                                                                                                                     |
| `method`    | no                               | `POST`         | HTTP method.                                                                                                                                                                     |
| `headers`   | no                               | `{}`           | Extra headers. `${NAME}` is replaced with the environment variable `NAME` when the request is sent, so secrets never reach the database. A missing variable is a start-up error. |
| `body`      | no                               | the event JSON | A JSON template, see below.                                                                                                                                                      |
| `timeout`   | no                               | `10`           | Seconds before the attempt counts as failed (up to 120).                                                                                                                         |
| `preset`    | no                               |                | `navidrome-wishlist` or `generic-json`.                                                                                                                                          |
| `secretEnv` | no                               |                | Name of an environment variable holding an HMAC secret.                                                                                                                          |

Requests always carry `Content-Type: application/json`, the server's user agent,
`X-SD-Event` (the event name) and `X-SD-Delivery` (the outbox id, stable across retries).

### Shortcuts

| Variable              | Same as                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `SD_HOOK_STARRED_URL` | `{"name": "env-starred", "events": ["track.starred"], "url": "<value>", "preset": "generic-json"}` |
| `SD_WISHLIST_URL`     | `{"name": "env-wishlist", "url": "<value>", "preset": "navidrome-wishlist"}`                       |

## Body templates

`body` is any JSON value. Inside strings, `{{placeholder}}` is replaced:

- A string that is exactly one placeholder becomes the raw value, keeping its type:
  `"{{timestamp}}"` becomes a number, and a missing value becomes `null`.
- Placeholders inside longer strings are inserted as text; a missing value becomes an empty
  string.
- Unknown placeholders are left as written, so a typo is visible in the receiver.

| Placeholder                | Value                      |
| -------------------------- | -------------------------- |
| `event`                    | event name                 |
| `timestamp`                | seconds since the epoch    |
| `user`                     | Subsonic user name         |
| `rating`                   | 0 to 5, for `track.rated`  |
| `song_id`                  | the song id on this server |
| `artist`, `title`, `album` | track metadata             |
| `isrc`                     | first known ISRC           |
| `musicbrainz_id`           | recording MBID             |
| `apple_url`                | Apple Music link           |
| `apple_track_id`           | iTunes track id            |
| `genre`                    | store genre                |
| `playlist`                 | playlist the track is in   |

## Presets

### `navidrome-wishlist`

For a wishlist service that accepts `POST {base}/api/want` and `POST {base}/api/unwant`. A
star puts the song on the want list:

```json
{ "artist": "Big Thief", "title": "Simulation Swarm", "heard_at": 1765000000 }
```

Removing the star takes it back off, with `POST {base}/api/unwant`:

```json
{ "artist": "Big Thief", "title": "Simulation Swarm" }
```

The wishlist deletes the song only while it is still just wanted; a song already bought or
owned stays. When this server finds a starred track in your library (you bought it), it
drops the star without an `unstarred` event, so buying a song sends no unwant.

- Events default to `["track.starred", "track.unstarred"]`.
- `200` and `201` are success. Any other 2xx is treated as a permanent failure, since the
  service did not confirm the want.
- `422` (the service rejected the track, for example a duplicate) is permanent and never
  retried.
- `5xx`, `503` included, `408` and `429` are retried.

### `generic-json`

Sends the event JSON. Any 2xx is success.

## Retries and the outbox

Every event is first written to the `deliveries` table, then sent by a background worker, so
the Subsonic call that caused it answers at once and a restart loses nothing.

- Retried: network errors, timeouts, `408`, `429` and `5xx`.
- Not retried: other `4xx` (and, for the wishlist preset, unexpected 2xx).
- Backoff: 30 s after the first failure, doubling each time, capped at 1 hour.
- After `SD_HOOK_MAX_ATTEMPTS` attempts (default 8) the delivery is marked `failed`.
- Housekeeping, about once an hour: delivered rows older than `SD_HOOK_RETENTION_DAYS`
  (default 30) are deleted, and only the newest 1000 failed rows are kept. Pending rows are
  never deleted.

Inspect deliveries:

```sh
node dist/cli.js deliveries              # newest 20
node dist/cli.js deliveries --failed --limit 50
curl -s -H "Authorization: Bearer $SD_ADMIN_TOKEN" "http://localhost:4534/admin/deliveries?status=failed"
```

## Signatures

With `secretEnv` set, each request carries

```
X-SD-Signature: sha256=<hex HMAC-SHA256 of the exact request body, keyed with the secret>
```

Verify it by computing the HMAC over the raw body bytes and comparing in constant time:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(rawBody, header, secret) {
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return (
    header.length === expected.length && timingSafeEqual(Buffer.from(header), Buffer.from(expected))
  );
}
```
