# Security policy

## Supported versions

Only the latest release gets fixes.

## Reporting a vulnerability

Please report security problems privately through GitHub: open the repository's Security tab
and choose "Report a vulnerability". Do not open a public issue. Expect a first reply within a
week.

## Scope and design notes

- subsonic-discover is meant for personal use behind your own network or reverse proxy. Put it
  behind HTTPS if it is reachable from the internet: Subsonic password and token auth are only
  as safe as the transport.
- Credentials are compared in constant time. Request logs redact `u`, `p`, `t`, `s`, `apiKey`
  and `token` query values.
- Hook header values that use `${VAR}` are expanded at send time and never stored in the
  database.
- Admin endpoints are disabled unless `SD_ADMIN_TOKEN` is set.
- The container runs as an unprivileged user and writes only to `/data`.
