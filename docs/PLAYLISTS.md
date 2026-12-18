# Genre playlists

Besides Discover Weekly, Weekly Exploration and Earlier picks, subsonic-discover builds genre
playlists: "Discover: Classic Rock", "Discover: Folk", or anything you define, and
[fixed playlists](#fixed-playlists) of songs you list. Two layers of
plain data in `config.json` decide them:

1. **Genre definitions**, the vocabulary: which MusicBrainz genres make up "Classic Rock". The
   shipped definitions are `genres/default.json`; yours add to them or replace them.
2. **Playlist definitions**: which playlists to build from those genres, how big, and from
   which years.

Both are optional. With neither, you get your four most-listened genres, as before.

## How a record finds its genre

Each candidate track carries MusicBrainz genre tags at three levels, with vote counts: the
recording ("pop 4, soft rock 2"), its release group, and the artist. Tags that are not
MusicBrainz genres (free-form tags) are ignored.

1. **Each tag goes to one definition.** Definitions are tried in order, and the first whose
   tags match takes it. A plain tag in a definition matches a whole word or phrase: `rock`
   matches "rock", "hard rock" and "indie rock" but not "krautrock". A tag written between
   slashes, `/electro/`, is a regular expression and matches anywhere ("electronica",
   "electropop"). `except` lists names a definition passes on to later ones.
2. **Each definition scores its strongest tag at each level**, weighted recording 3, release
   group 2, artist 1. So a record tagged "pop 5" and also "funk 2, soul 2, disco 1" is Pop:
   several weaker R&B tags do not add up to beat one strong pop tag. Ties go to the larger
   total of all tags.
3. **A parent's bare name sides with its children.** Hard Rock and Classic Rock are children
   of Rock (`"parent": "Rock"`). Nearly every rock record is also tagged plain "rock", so that
   tag votes for whichever child the record leans to, and for Rock only when the record has no
   child vote.
4. **Claims take an era.** A claim moves a record from the genre that would win it to another,
   by year. The shipped ones: Classic Rock takes records from Pop released before 1990 that
   are also tagged as Classic Rock (a 1976 single tagged "pop 4, soft rock 2"; the same tags on
   a 2014 record stay Pop), and takes hard rock released before 1990 (Hard Rock is the sound
   from 1990 on); Rock takes Classic Rock records released in 1990 or later.

   "Also tagged" means the record's own Classic Rock vote is at least `minShare` (5%) of its
   Pop vote. A bare "rock" that sides with Classic Rock (rule 3) does not count here: it says
   the record is rock of some kind, not that it is soft rock. So one stray tag does not move
   one of the most tagged pop records there is. The 5% comes from the pre-1990 records Pop
   wins in a real refresh:

   | Record                                                                                      | Own Classic Rock vote | Pop vote | Share | Bucket       |
   | ------------------------------------------------------------------------------------------- | --------------------: | -------: | ----: | ------------ |
   | Andrew Gold, "Lonely Boy" (1976)                                                            |                    10 |       14 |  0.71 | Classic Rock |
   | Gino Vannelli, "I Just Wanna Stop" (1978)                                                   |                     7 |       17 |  0.41 | Classic Rock |
   | Michael McDonald, "I Keep Forgettin'" (1982)                                                |                     7 |       21 |  0.33 | Classic Rock |
   | Loggins and Messina, "Your Mama Don't Dance"                                                |                     4 |       13 |  0.31 | Classic Rock |
   | Hall and Oates, "Rich Girl" (1976)                                                          |                    10 |       40 |  0.25 | Classic Rock |
   | Andy Gibb, "I Just Want to Be Your Everything" (1977)                                       |                     3 |       22 |  0.14 | Classic Rock |
   | Captain and Tennille, "Love Will Keep Us Together" (1975)                                   |                     3 |       29 |  0.10 | Classic Rock |
   | Michael Jackson, "Human Nature" (1982)                                                      |                     3 |      151 |  0.02 | Pop          |
   | Michael Jackson, "P.Y.T.", "Rock with You"; a-ha; Dead or Alive                             |                     0 |          |     0 | Pop          |
   | The year is the one the song first came out. ListenBrainz and the store often date a single |
   | by a later compilation or remaster, and a reissue is never earlier than the original, so a  |
   | year seen anywhere tells "no later than". That settles a "before 1990" claim when it is     |
   | below 1990; anything else needs the first-release date. When a record's genre hangs on      |
   | such a claim and the first-release date is not already known, it is looked up on            |
   | MusicBrainz (once per recording, remembered), for those records only. A record whose year   |
   | still cannot be established keeps the genre that leads it: the claim is not applied, and    |
   | `classify` says so.                                                                         |

5. **The highest score wins.** A record with no MusicBrainz genres uses its store genre
   (Apple's), matched the same way; Apple's catch-all names "Alternative", "Pop" and "Rock"
   count only when the record has no MusicBrainz genre at all.

## The shipped vocabulary

From `genres/default.json`, in precedence order. A test checks this table against the file
(`npm run docs:genres` rewrites it).

<!-- genre-table:start -->

| #   | Genre        | Tags                                                                                                                                                                                                                                                                                         | Notes                                                                                   |
| --- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1   | Hard Rock    | `hard rock`, `post-grunge`, `/^grunge$/`, `alternative metal`, `nu metal`, `stoner rock`                                                                                                                                                                                                     | child of Rock                                                                           |
| 2   | Classic Rock | `classic rock`, `soft rock`, `yacht rock`, `glam rock`, `arena rock`, `aor`, `rock and roll`, `rock & roll`, `blues rock`, `blues-rock`, `southern rock`, `heartland rock`, `/^progressive rock$/`, `prog-rock/art rock`, `/^art rock$/`, `symphonic rock`, `psychedelic rock`, `roots rock` | child of Rock; claims Pop tagged Classic Rock before 1990; claims Hard Rock before 1990 |
| 3   | Metal        | `/metal/`, `grindcore`, `djent`, `deathcore`, `sludge`                                                                                                                                                                                                                                       |                                                                                         |
| 4   | Punk         | `/punk/`, `hardcore`, `emo`, `screamo`, `oi`                                                                                                                                                                                                                                                 |                                                                                         |
| 5   | Hip Hop      | `/hip[ -]?hop/`, `rap`, `trap`, `drill`, `grime`, `boom bap`                                                                                                                                                                                                                                 |                                                                                         |
| 6   | Electronic   | `/electro/`, `/techno/`, `/house/`, `/trance/`, `/edm/`, `dubstep`, `drum and bass`, `jungle`, `idm`, `/synth/`, `ambient`, `downtempo`, `breakbeat`, `uk garage`, `2-step`, `chillwave`, `/dance/`, `/club/`, `bass music`, `vaporwave`, `trip hop`                                         |                                                                                         |
| 7   | R&B and Soul | `r&b`, `/soul/`, `/funk/`, `motown`, `new jack swing`, `quiet storm`, `disco`                                                                                                                                                                                                                | except `pop soul`                                                                       |
| 8   | Jazz         | `/jazz/`, `bebop`, `/swing/`, `big band`, `bossa nova`                                                                                                                                                                                                                                       |                                                                                         |
| 9   | Blues        | `blues`                                                                                                                                                                                                                                                                                      |                                                                                         |
| 10  | Country      | `/country/`, `bluegrass`, `honky tonk`, `americana`                                                                                                                                                                                                                                          |                                                                                         |
| 11  | Folk         | `/folk/`, `/singer.?songwriter/`, `/acoustic/`                                                                                                                                                                                                                                               |                                                                                         |
| 12  | Classical    | `/classical/`, `baroque`, `romantic era`, `/opera/`, `orchestral`, `chamber music`, `/symphon/`, `choral`, `minimalism`, `contemporary classical`                                                                                                                                            |                                                                                         |
| 13  | Reggae       | `/reggae/`, `dancehall`, `rocksteady`, `ska`, `dub`                                                                                                                                                                                                                                          |                                                                                         |
| 14  | Latin        | `/latin/`, `reggaeton`, `salsa`, `/cumbia/`, `bachata`, `/merengue/`, `/tango/`, `bolero`, `/samba/`, `mpb`, `sertanejo`, `/corrido/`, `/regional mexican/`, `/banda/`                                                                                                                       |                                                                                         |
| 15  | Soundtrack   | `soundtrack`, `/score/`, `video game music`, `musical`, `show tunes`                                                                                                                                                                                                                         |                                                                                         |
| 16  | Indie        | `/indie/`, `shoegaze`, `dream pop`, `lo-fi`, `bedroom pop`, `jangle`, `twee`, `post-punk revival`                                                                                                                                                                                            |                                                                                         |
| 17  | Rock         | `/rock/`, `britpop`, `psychedelic`, `garage`, `alternative`, `new wave`, `post-punk`, `krautrock`, `/prog/`                                                                                                                                                                                  | except `pop rock`; claims Classic Rock from 1990                                        |
| 18  | Pop          | `/pop/`, `/schlager/`, `easy listening`, `adult contemporary`                                                                                                                                                                                                                                |                                                                                         |
| 19  | World        | `/afrobeat/`, `/afro/`, `highlife`, `k-pop`, `j-pop`, `/world/`, `celtic`, `flamenco`, `fado`, `qawwali`, `bhangra`                                                                                                                                                                          |                                                                                         |

<!-- genre-table:end -->

## Changing the vocabulary

`genreDefinitions` in `config.json` lists definitions in the same format:

| Key               | Required | Meaning                                                                                                                                                                                                                                                                                      |
| ----------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | yes      | The genre's name. Naming a shipped genre replaces it.                                                                                                                                                                                                                                        |
| `tags`            | yes      | Genre names it takes: plain words or phrases, or `/patterns/`.                                                                                                                                                                                                                               |
| `except`          | no       | Names it does not take, passed on to later definitions.                                                                                                                                                                                                                                      |
| `parent`          | no       | The broader genre this one splits off from; the parent's bare name then sides with its children.                                                                                                                                                                                             |
| `claims`          | no       | `[{ "from": "Pop", "whenTagged": "self", "minShare": 0.05, "yearBefore": 1990 }]`: records `from` would win, released before `yearBefore` or in or after `yearFrom`; with `whenTagged: "self"` only those whose own vote here is at least `minShare` (0 to 1, default 0.05) of the winner's. |
| `before`, `after` | no       | Where it goes in the order: before or after the named definition.                                                                                                                                                                                                                            |

A definition that replaces a shipped one keeps its place unless it gives `before` or `after`.
A new one without a place goes last, so a shipped definition that matches the same names wins
over it: place it ahead of the definition it should take names from.

Problems are configuration errors at start-up, naming the definition: an empty `tags` list, a
pattern that is not a valid regular expression, a `parent` or `before` that names nothing.

## Defining playlists

`playlists` in `config.json` replaces the `genres` list and `SD_GENRE_MODE`. Each entry is a
playlist of one or more genres, or your top genres (or [new releases](#new-releases), or a
[fixed list](#fixed-playlists) of songs):

| Key           | Default                                  | Meaning                                                                                              |
| ------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `genre`       |                                          | One genre name. Give this or `genres`.                                                               |
| `genres`      |                                          | Several genre names; a track in any of them qualifies. Needs a `name`.                               |
| `name`        | `Discover: <genre>`                      | The playlist name clients show.                                                                      |
| `id`          | `pl-` and the name in lower case, dashed | The id clients pin. "Discover: Hip Hop" is `pl-discover-hip-hop`. Keep it when renaming.             |
| `years`       | any                                      | `{ "from": 1970, "to": 1979 }`, inclusive, either end optional. Tracks of unknown year are left out. |
| `eras`        | none                                     | The mix of eras: see [Eras](#eras).                                                                  |
| `brief`       | none                                     | What the list should feel like, in plain words, for the [AI review](#ai-review).                     |
| `size`        | `SD_GENRE_PLAYLIST_SIZE` (20)            | Tracks wanted.                                                                                       |
| `minTracks`   | `SD_GENRE_MIN_TRACKS` (15)               | Fewer than this and the playlist is not published that week.                                         |
| `color`       | the template's palette                   | Cover colour, `#rrggbb`.                                                                             |
| `shared`      | `false`                                  | May repeat tracks that earlier genre playlists hold.                                                 |
| `seeds`       | `5`                                      | Seeds for each personal lane that widens it: your most played recordings and artists in its genres.  |
| `tagRadio`    | `true`                                   | Whether ListenBrainz tag radio may fill what the personal lanes leave.                               |
| `refresh`     | the global schedule                      | When it resets: `{ "day": "fri", "hour": 5 }`, `hour` optional. See [Reset days](#reset-days).       |
| `energyOrder` | `true`                                   | `false` keeps the built order when `SD_AI_ENERGY_ORDER` orders playlists by energy.                  |
| `seeded`      | none                                     | Steer it by seed artists instead of your taste: see [Seeded playlists](#seeded-playlists).           |

Years are the year the song first came out, never a reissue's or a compilation's. When
ListenBrainz does not report it for a recording, a candidate for a playlist with `years` or
`eras` is looked up on MusicBrainz (once per recording, remembered); without an answer the
earliest year seen anywhere is used. A served song shows its first-release year when known,
not the date of the store album its preview comes from; when the bank has dated the song by
the artist's earliest recording, that year is stored for it whichever playlist serves it. Recordings shorter than 75 seconds (skits, interludes,
intros) are left out of genre playlists when MusicBrainz knows the length.

`{ "auto": "topGenres", "count": 4 }` stands for your `count` most-listened genres, each its own
playlist, skipping genres a `genre` entry already covers; `size` and `minTracks` work as above.

### Eras

`eras` splits a playlist's places among ranges of first-release years:

```json
{
  "genre": "Hip Hop",
  "years": { "from": 1986 },
  "eras": [
    { "from": 2015, "share": 0.65 },
    { "from": 1988, "to": 1999, "share": 0.2 }
  ]
}
```

| Key          | Meaning                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| `from`, `to` | The era's years, inclusive, either end optional; eras must not overlap.  |
| `share`      | Of the playlist's places, the part filled from this era first (0 to 1).  |
| `max`        | Of the playlist's places, the most this era may take (0 to 1). Optional. |

Each era needs `share`, `max` or both; the shares add up to 1 at most, and an era must lie in
`years`. The playlist is filled era by era, each with its share of places (rounded) from its
best candidates, then the places left from the best candidates of any year, skipping an era
that has reached its `max`. An era the week's candidates cannot fill is widened by the
playlist's lanes (below); if they cannot fill it either, its places go to other years, so a
list is never short only because one era ran dry. With 20 places, `"share": 0.65` is 13 and
`"max": 0.1` is 2.

**Overlap.** Playlists are filled in the order listed, after Discover Weekly. A track that an
earlier playlist took is not offered to a later one, so each track is in at most one genre
playlist, and the first that wants it gets it. A `shared` playlist may take tracks earlier
playlists hold, and does not keep its own from later ones.

**Short weeks.** A genre playlist is filled first from the week's candidates. When those run
short, it is widened by lanes of its own, most personal first:

1. recordings similar to your most played recordings in that genre (ListenBrainz labs);
2. the top tracks of artists similar to your most played artists in that genre;
3. with `SD_DEEZER_LANE` on, the Deezer artist radio of your most played artists in that
   genre and the top tracks of Deezer-related artists you do not know, matched to MusicBrainz
   by ISRC for their genre and first-release year (a track no recording matches is left
   out);
4. ListenBrainz tag radio for the genre's tags, the least personal, unless `tagRadio` is false.

For a genre you have not listened to at all, only tag radio has anything to offer. `status` and
`/admin/status` show, per playlist, how many tracks came from the week's pool, from the
personal lanes and from tag radio, and its stock: the distinct artists it had to choose from
(its genres and years, unheard, not owned, not offered before, before previews are looked up),
in all and per era, against a target of three per place. The refresh log warns about a
playlist or an era under its target. With the AI review on, a playlist whose pool cannot
fill its draft (three times its size) is widened by the lanes above, so the review has that
many to choose from when the lanes allow.

Problems are configuration errors at start-up, naming the playlist: a genre that is not
defined, two playlists with one id (or an id the server uses itself), a year range that ends
before it starts, several genres without a name, a seeded playlist that is `shared` or runs
with `SD_BANK=off`.

### New releases

`{ "newReleases": {} }` is a playlist of what came out recently from artists you listen to now,
as 30 second previews like the rest:

| Setting                     | Default                           | Meaning                                                                    |
| --------------------------- | --------------------------------- | -------------------------------------------------------------------------- |
| `newReleases.days`          | `7`                               | Releases from the last this many days, today included; at most 90.         |
| `newReleases.size`          | `50`                              | Tracks wanted.                                                             |
| `newReleases.perArtist`     | `2`                               | Tracks per artist at most.                                                 |
| `newReleases.minListens`    | `1`                               | Your listens for the artist needed, over all time.                         |
| `newReleases.recentListens` | `5`                               | Your listens for the artist needed in the last `recentDays` days (0: any). |
| `newReleases.recentDays`    | `365`                             | The window `recentListens` counts in, in days (1 to 500).                  |
| `newReleases.fillFromYear`  | `true`                            | When the week is thin, fill with this year's releases you missed.          |
| `name`, `id`                | `New Releases`, `pl-new-releases` | As for other playlists.                                                    |
| `minTracks`, `color`        | `1`, palette                      | As for other playlists.                                                    |
| `refresh`                   | the global schedule               | When it resets, as for other playlists.                                    |
| `energyOrder`               | `true`                            | As for other playlists.                                                    |

The releases come from ListenBrainz's fresh releases for your user: one request covers every
artist you have played, and it reports your listen count for each over all time. ListenBrainz
lists only artists you have played at least 10 times, so a `minListens` below 10 behaves like
10, and serves at most 90 days of releases. An artist you played a lot years ago stays on that
list for good, so the artist also needs `recentListens` listens in the last `recentDays` days.
Those are counted from your own listen history by the history walk (`SD_HISTORY_WALK`), which
keeps each listen of the window by artist: no extra request, any window, every artist. Songs
of the library playlists named in `SD_TASTE_EXCLUDE_PLAYLISTS` (a background playlist, say) are
not counted. A
release credited to several artists qualifies through any of them, matched by MusicBrainz
artist id, or by name (the full credit or its lead artist) for listens ListenBrainz could not
match; the "[unknown]" artist never counts. The first refresh after the window is set (or made
longer) counts back through your history in the walk's usual passes; until it has covered the
whole window, and whenever `SD_HISTORY_WALK=false`, the playlist uses the all-time rule alone
(newest releases first) and the log says so. With a library server configured, the artist
must also be in your library. Albums, EPs and singles
count; live, compilation, remix and demo releases do not. A track whose recording first came
out before the window is left out. A reissue MusicBrainz files under a new recording is caught
by its song (the MusicBrainz work): a track is left out when an artist of the release has an
earlier studio recording of the same song (J.J. Cale's "Roll On", first out in 2009, came
back as a 2026 single on a new recording). A cover of someone else's song, and a song the
artist only played live before, stay. With `SD_EXCLUDE_HOLIDAY` on, a track whose song
MusicBrainz files as Christmas or holiday music is left out too, even when the recording
itself has no genre yet and the store files it elsewhere (a new "Fairytale of New York" that
Apple files as Folk). These checks cost two MusicBrainz requests per song, only for the
tracks the playlist would take, kept 30 days. Tracks are taken from each
release's MusicBrainz track list, the title track first, then in track order. The artists you
have played most in the window come first, your listens of the last 90 days counting twice, so
an artist you play this season comes before one you played often in the spring; between
equals, the newer release comes first. A track named as a version ("Dogs
(early version rough mix)", "Jiyara (extended mix)") is matched only to a store track with
that version's words in its title; when the store has only the original or the album cut, the
track is left out rather than previewed as a different recording. Blocked, owned, heard and
already-offered tracks are skipped as everywhere else.

When the week's releases give fewer than `size` tracks, `fillFromYear` fills the rest with
releases from earlier in the calendar year by artists that pass the same rules (recent
listens, library, new music only) and that you have heard nothing from, after the week's:
by recent listens, then newest first, with the per-artist cap counted across both. The last
90 days come from the same fresh releases feed. Before that, MusicBrainz is asked about the
60 artists you have played most lately: their albums, EPs and singles, then each new one's
release, one request a second. Track lists are read, best release first, only until the
fill holds twice the tracks wanted, tracks offered before aside. The answers are kept (an
artist's list for 28 days, a release for good, a track list for 30 days), so the first run
after the setting takes a few minutes and later ones take seconds. A MusicBrainz server
error is waited out (2, 5, then 15 seconds); a release whose track list still cannot be read
is passed over, and three in a row stop the list for that run. A track offered once is not offered again, so the fill
drains over the weeks; the description adds "then releases from earlier this year you have
not heard" whenever the list holds any. The fill needs the recent counts, so it waits while
they are not ready. Fewer than `size` is still fine; with none, the playlist is left out that
week. When the releases cannot be read at all (ListenBrainz or MusicBrainz failing), the list
is not rebuilt: the copy served before stays until the next run.

```json
{
  "playlists": [{ "name": "Release Radar", "id": "pl-release-radar", "newReleases": { "days": 7 } }]
}
```

`classify` does not apply: a new release is chosen by date and artist, not genre.

Release data arrives late. On Wednesday 2026-12-09 ListenBrainz listed 88 releases for the
coming Friday, while the two Fridays before had 988 and 993 by then: most of a Friday's
releases are entered in MusicBrainz in the days after. With `days: 7`, a list that resets on
Friday covers Saturday to Friday, so a release from the previous Friday entered after that
reset is never offered. `days: 8` takes in the previous Friday as well; what was already
offered then is not offered again (see "Reset days").

### Seeded playlists

A genre entry with `seeded` is steered by a list of seed artists instead of your taste: a
playlist for another listener, say, or for a corner of music you do not play. Its
name is whatever `name` says (no "Discover:" prefix is added to a multi-genre entry), and it
resets with the others.

```json
{
  "name": "Roots",
  "id": "pl-roots",
  "size": 20,
  "genres": ["Classic Rock", "Rock", "Blues", "Hard Rock", "Metal", "R&B and Soul"],
  "eras": [
    { "to": 1989, "share": 0.85 },
    { "from": 1990, "max": 0.15 }
  ],
  "seeded": {
    "artists": ["Muddy Waters", "Chuck Berry", "Howlin' Wolf", "Little Richard"],
    "library": true,
    "startedBy": 2000,
    "styleCap": 0.5
  },
  "brief": "50s and 60s rock and roll, classic rock, older hard rock and blues; deep cuts and lesser-known artists of the era over radio staples"
}
```

| Key                | Default  | Meaning                                                                                                                                  |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `seeded.artists`   | required | The seed artists, as names.                                                                                                              |
| `seeded.library`   | `false`  | Also seed from the library artists whose genre tag is in its genres, most songs owned first, 20 at most; each must pass the career rule. |
| `seeded.startedBy` | none     | Leave out artists whose career started after this year; only the named `artists` are exempt.                                             |
| `seeded.styleCap`  | none     | The most of the list one style area may take (0 to 1); the list is published short rather than pass it.                                  |

**Where its songs come from.** Only from the [bank](#candidate-bank), and only from songs the
replenisher banked for it from its seeds, one seed a lane step: the top tracks of artists
Last.fm finds similar to a seed (with a Last.fm key; songs over `SD_LASTFM_MAX_PLAYCOUNT`
plays left out), [one step out](#the-replenisher) from a seed, a seed's Deezer radio, and a
seed's own deep cuts. A seed's own songs come only as deep cuts: songs past its ten most played
on Deezer, three at a time. Your listening is never read for it: not your top artists, songs
or genres, not `SD_LASTFM_SKIP_KNOWN` (an artist you know may be in it), not the AI scout,
not the AI proposals and not the era playlists lane. The library seeds come from your library
by membership alone, never from play counts, and only those whose careers pass the rule below
are used. Each week the songs it has banked are shuffled
afresh (the same order for a second refresh in that week), then the eras and the guard rails
below pick the list; with the AI review on, the review picks the best fits from a draft three
times its size, judging by the `brief`.

**Two guard rails, no fixed counts.** One song per artist (whatever `SD_MAX_PER_ARTIST` says),
and no style area above `styleCap` of the list. The style areas are: songs first released
before 1970 (whatever their genre); Classic Rock and Rock; Hard Rock and Metal; Blues; and any
other genre on its own. When the cap leaves the list short, it is published short (down to
`minTracks`). Everything else is left to chance, so the mix changes from week to week.

**The career rule.** With `startedBy`, an artist whose career started after that year is not
banked for it. An artist with a song found from that year or before needs no lookup. For the
rest, Deezer is asked first: the artist's albums, singles and compilations are read once and
the earliest release date kept for good. Deezer lists only reissues or later albums for some
old artists (an artist active since the 1950s can show 2004), so when Deezer's year is after
`startedBy`, MusicBrainz is asked to confirm before the artist is left out: the artist's begin
year, or where that is missing the earliest first release among its release groups (one
lookup, kept for good). The artist is left out only when MusicBrainz also puts the start after
`startedBy`. The MusicBrainz artist is the one credited on the recording the song was matched
to by its ISRC; without one, a name search is taken only when its best match has the artist's
name and no other result shares that name, so a younger namesake can neither condemn an old
artist nor an older one vouch for a young one. An artist MusicBrainz cannot place is kept, and
one it cannot answer for (busy, down) is kept and asked about again next run. Each artist left
out is logged (`career rule: artist left out of a seeded playlist`, with both years), as is
each one MusicBrainz kept against Deezer's year. Only the named `artists` are exempt. A
library seed must pass too before it is used as a seed: a song of it in your library from
`startedBy` or before settles it with no lookup (the library's year is the album's, so a
reissue there only sends it to the lookups); otherwise the same two lookups decide, and a
library artist left out is logged (`career rule: library artist not used as a seed`). An old
artist's late recording is allowed; the `eras` keep those rare.

**Kept apart from the other playlists.** A song banked for it counts only for it, and songs
banked for the other playlists never count for it, so neither steers the other. It never takes
a song another playlist holds this week, a song offered before, a heard song or a library song,
like every playlist; the AI review never moves another playlist's song into it, nor one of its
songs into another. Its songs from last week are not offered again in Earlier picks.

**Kept out of your taste.** Its songs, once served, are listed in `taste_excluded` for good:

- a play scrobbled to this server is kept (in `plays`, and it fires `track.played`), but it
  does not count as heard here, so it does not make its artist known to `SD_LASTFM_SKIP_KNOWN`,
  the AI scout or the Deezer lanes;
- a listen of it in your ListenBrainz history does not count for its artist either: not as a
  recent listen (New Releases, the Deezer lanes, the AI scout's taste profile) and not as an
  artist you know;
- a star is saved and fires `track.starred` as for any song, but sends no ListenBrainz love
  even with `SD_LISTENBRAINZ_LOVE_ON_STAR`;
- skips are not tracked for any playlist.

This server sends nothing to ListenBrainz or Last.fm when a song is played: a play is stored
here and fires the `track.played` hook, nothing else. The only thing it ever sends
ListenBrainz is the love on star, which a seeded playlist's song does not get. What it cannot
control: a client set to scrobble to ListenBrainz or Last.fm itself
(most players can) sends those plays straight to that service, where they shape ListenBrainz's
own recommendations, generated playlists and similar listeners, which are computed on its
servers. Turn that off in the client for this server, or accept it. A `track.played` hook you
point at a scrobbler gets the playlist's name in `{{playlist}}`, so the receiver can skip
those plays.

**Short lists.** When a build comes out under `size`, the refresh log says how many it got and
why, as for an era short of its share: `seeded playlist served below its size` with the songs
(`17/20`), the artists the style cap held back and the areas it found full, and how many
artists the career rule has left out of the bank so far.

**What it costs.** Nothing at the refresh beyond the preview lookups of the songs picked. In
the replenisher, per seed and lane step: Last.fm one similar-artists call and up to eight
top-tracks calls, then one Deezer search a song; one step out about six Deezer calls; the
radio two; the deep cuts two; then the usual MusicBrainz ISRC search (one per 40 songs) and
first-release dating (one search a new song), and a Deezer track read for a song from a list
that carries no ISRC. The career rule adds one Deezer request per artist with no song from
`startedBy` or before, once ever, and two (the artist search and its albums) per library seed
with no library song from `startedBy` or before, once ever: at most 40 on a first fill with
20 library seeds, none after. MusicBrainz is asked only about an artist Deezer would leave
out: one lookup when the song's recording names the artist, two (a search, then the lookup)
for a library seed, once ever. Each lane step is remembered for 28 days, like the others.

### Fixed playlists

`{ "name": ..., "fixed": [...] }` is a playlist of exactly the songs listed, in that order,
as 30 second previews. It is not generated: no taste, no lanes, no bank, no review.

```json
{
  "name": "Discover: 40s & 50s",
  "fixed": [
    { "artist": "The Penguins", "title": "Earth Angel", "year": 1954 },
    { "artist": "Elvis Presley", "title": "Hound Dog" }
  ]
}
```

| Key       | Default                                  | Meaning                                                                   |
| --------- | ---------------------------------------- | ------------------------------------------------------------------------- |
| `name`    | required                                 | The playlist name clients show.                                           |
| `fixed`   | required                                 | The songs: `artist` and `title`, and the year it first came out (`year`). |
| `id`      | `pl-` and the name in lower case, dashed | As for other playlists ("Discover: 40s & 50s" is `pl-discover-40s-50s`).  |
| `color`   | the template's palette                   | Cover colour, `#rrggbb`.                                                  |
| `refresh` | the global schedule                      | When it is rebuilt, as for other playlists.                               |

**The original recording.** Each song is looked up in the store by its artist and title (25
results). Only a store track credited to that artist is taken, never a karaoke, tribute,
live, remix or re-recorded version, and of those the one the store dates earliest, so
another artist's cover never stands in for the original, and the artist's own later remake
(a 1989 film soundtrack's "Great Balls of Fire") rarely does: only a remake the store
dates as early as the original can still be taken. A song with
no such preview is left out and logged (`fixed playlist track left out`, reason `no preview`);
it is tried again at the next refresh. A song the store files as children's music is never
served, as everywhere. `year`, when given, is the year the song shows, since
a store dates an old song by the compilation it sells it on.

**Resolved once.** A song's preview, once found, is kept (in `fixed_previews`) and never looked
up again, so the list serves the same recording every week, and a refresh that rebuilds it
costs no store requests.

**The same every week.** The list does not rotate. Played, heard and earlier-offered songs
stay, and holiday music stays too. Only two things leave a song out: you own it by that
artist (on your library server, by artist and title, recording MBID or ISRC; a cover of it by
someone else does not count), or you blocked it (rated it 1). The owned sweep drops a song you
buy between refreshes, as for every playlist. A song the list serves counts as offered, so the
discovery playlists built after it that week and in later weeks leave it out, and Earlier
picks never takes it.

**Without ListenBrainz.** A fixed playlist needs no ListenBrainz user. With
`SD_LISTENBRAINZ_USER` unset, a refresh builds the fixed playlists alone and the discovery
playlists are left out; with it set, they are built together.

Problems are configuration errors at start-up: a missing `name`, an empty list, a song without
an artist or title, the same artist and title twice, a key it does not know.

### Reset days

Every playlist resets on the global schedule, `SD_REFRESH_DAY` at `SD_REFRESH_HOUR` (Monday
05:00 by default), unless its definition has its own:

```json
{
  "name": "Release Radar",
  "id": "pl-release-radar",
  "newReleases": {},
  "refresh": { "day": "fri" }
}
```

`day` is `mon`..`sun` (or the full name) or `daily`; `hour` is 0 to 23 and defaults to
`SD_REFRESH_HOUR`. An `auto` entry's `refresh` applies to all the top-genre playlists it makes.
Discover Weekly, Weekly Exploration and Earlier picks always follow the global schedule.

Each playlist's description ends with when it resets, from its schedule as configured now:
"Updates every Friday.", "Updates every Monday." or "Updates daily.".

A scheduled run rebuilds the playlists due that day and leaves the others exactly as they
were, still served. It gathers only what those playlists need: a run for a new releases list
alone brings the listen history up to date (its recent-listens rule reads it), asks MusicBrainz
for its fill, and does not
read the discovery lanes. Across schedules:

- **No repeats while served.** A track in a playlist that is not rebuilt is not put in any
  other playlist, so a Friday list and the Monday lists never share a track.
- **The offer window is one rule for all.** A track first offered more than
  `SD_OFFER_WINDOW_DAYS` (6) days ago is not offered again in any playlist; one offered more
  recently may be, so rebuilding a list within its week gives the same week. A track offered
  in Monday's lists can reach Friday's list only if no served list holds it.
- **Earlier picks** draws from the playlists of the run before, as always.
- **Missed runs** are caught up on start one schedule at a time (`SD_REFRESH_ON_START`): a
  missed Friday rebuilds the Friday playlists only.
- **By hand:** `node dist/cli.js refresh` rebuilds everything; `--playlist pl-release-radar`
  one playlist (a top-genre playlist's id rebuilds all of them); `--schedule fri` the
  playlists on that schedule. `status` and `/admin/status` show each playlist's last and next
  reset.

### The older settings

Without `playlists`, the older settings are read as playlist definitions, so existing setups
behave as before:

| Setting                              | Same as                                                               |
| ------------------------------------ | --------------------------------------------------------------------- |
| `SD_GENRE_MODE=auto` (the default)   | `[{ "auto": "topGenres", "count": SD_GENRE_PLAYLISTS }]`              |
| `SD_GENRE_MODE=list` with `"genres"` | one `{ "genre": ... }` per name, `minTracks` 0 (published when short) |
| `SD_GENRE_MODE=off`                  | `[]`; it also turns off a `playlists` list                            |

`SD_GENRE_PLAYLIST_SIZE` and `SD_GENRE_MIN_TRACKS` remain the defaults for every entry.

## Candidate bank

With `SD_BANK` on (the default), genre playlists also choose from a bank of candidates kept
between runs (the `candidate_bank` table). Only genre playlists read it; Discover Weekly,
Weekly Exploration, Earlier picks and new releases lists keep their weekly gather.

- **What goes in:** every candidate a genre playlist considered and did not take, from the
  week's pool and its lanes, and what the replenisher finds (below). Each is kept once, by
  artist and title, with its genre tags, first-release year, length, ISRCs and store links,
  and flagged once: holiday, shorter than 75 seconds, a title naming a version ("Live",
  "Remastered"). Its genre is never stored: it is decided again at each build from the tags
  and year under the genre definitions of the day, so changing a definition re-sorts the bank.
- **What comes out:** at each build every banked candidate is checked again against what
  changed since it was banked. A candidate now heard, owned, blocked or offered more than
  `SD_OFFER_WINDOW_DAYS` ago leaves the bank, as does every candidate a playlist takes, and
  every candidate `SD_BANK_DAYS` (90) days after it was first banked. Flagged candidates and
  those whose preview was not found stay out of playlists.
- **Order:** the week's candidates first, then the bank's oldest first; with the AI review on,
  candidates with a cached fit for the playlist come first, best fit first (one without a fit
  ranks as 5.5).
- **Off:** `SD_BANK=off` leaves genre playlists exactly as without a bank: the table is neither
  read nor written, and nothing is replenished.

An upgraded database starts with an empty bank, and the playlists come out as before until it
has stock. Once the bank holds three artists per place for a playlist, its draft fills from
the week's candidates and the bank and the widening lanes are not asked: the build then needs
no outside request for that playlist beyond a preview whose cache entry has lapsed.

### Buckets and stock

A bucket is one era of a genre playlist (or the whole playlist when it has no eras). Its stock
is the distinct artists it can choose from; its target is three per place (`"share": 0.75` of
20 places is 15 places, 45 artists). The places no era owns form the "rest" bucket, whose
years are the playlist's `years` less its eras, less the years another genre playlist's
definition claims outright (Classic Rock takes hard rock released before 1990, so a Hard Rock
playlist from 1968 with eras from 1985 has no rest years). A rest with no years left has a
target of 0: its places are filled from the eras' surplus at the build, and the replenisher
does not work it. Otherwise the replenisher aims the rest's lanes at its own years. One track per artist per list means artists, not tracks,
are what runs out. `status` and `/admin/status` show, per bucket, the bank's stock and target
(`bank`), and for each genre playlist rebuilt, the artists it chose from, how many were
banked, and weeks of cover (artists divided by places: how many weekly draws the stock lasts)
(`stock`). The refresh log warns about a bucket under one week of cover, and about a playlist
served below an era's share because that bucket ran out.

### The replenisher

`node dist/cli.js replenish [--budget N]` refills the bank apart from the playlist build. It
also runs each day at `SD_BANK_HOUR` when set, and at the start of a refresh that rebuilds
genre playlists while a bucket is under target (`SD_BANK_BEFORE_REFRESH`). It takes the
refresh lock, so it never runs beside a refresh, and is safe while the server serves.

It works in rounds: each round gives every bucket under its target one lane step, the bucket
with the lowest stock against its target first, so one bucket cannot spend the budget while
the others wait, and a bucket that reaches its target draws no more steps. It stops when every
bucket meets its target, `SD_BANK_BUDGET` (1,500) outside requests are spent (a step that
started finishes, so a run can pass the budget by one step), or the lanes have nothing left
for the buckets still short. A step banks whatever fits any playlist, so a step for one
bucket can fill another; when a lane's last three steps for a bucket banked songs and none of
them landed in that bucket, the lane is set aside for that bucket until the next run and the
bucket tries its next lane. A [seeded playlist](#seeded-playlists)'s buckets count only the
songs banked for it and try only the lanes that start from its seeds; the rest is the same.
The lanes, in the order a bucket tries them:

1. **Last.fm** (with `SD_LASTFM_API_KEY`): tracks Last.fm finds similar to your most played
   songs in the bucket's genres (in the era's years, for an era), then the top tracks of
   artists similar to your top artists there, then of the top artists of the genres' tags
   (your most common fine genres there, then the definition's plain tags), a page at a time.
   Artists you have listened to (`SD_LASTFM_SKIP_KNOWN`) and songs with more than
   `SD_LASTFM_MAX_PLAYCOUNT` (5,000,000) Last.fm plays are left out before anything is looked
   up, so the lane leans to lesser-known music; each song left is found on Deezer with one
   search, whose answer carries the ISRC. No Last.fm account or username is used.
2. **Era playlists:** Deezer playlists titled for a decade the era covers and the genre ("70s
   hard rock", "2020s pop"): the lane that aims at an era.
3. **One step out:** artists Deezer relates to the artists related to the bucket's own
   (banked ones first, else your top artists in the genre), least-followed first, so the stock
   reaches past the genre's best-known names.
4. **Genre radio:** Deezer radio of your top artists in the genre and their related artists
   new to you (the lane described under [Short weeks](#defining-playlists)).
5. **AI proposals** (`SD_AI_PROPOSE`, off by default): Claude proposes artists for the bucket
   from the playlist's genres, era and brief, your taste profile (the AI scout's) and an
   exclusion list of artists already banked. A proposal is only a name: it is looked up on
   Deezer by exact name and its top tracks go through the same checks as every lane, so an
   invented artist or song is never banked. The run reports how many proposals it verified.

Every track a lane finds is matched by its ISRC to a MusicBrainz recording credited to the
same artist, which gives its first-release year. MusicBrainz often files a remaster or a
compilation track as a recording of its own, first out with the reissue (Montrose's "Rock
Candy", 1973, came back as a recording first out in 2020), so a new song a genre playlist could
take is then dated by its first release across the artist's recordings of the same title: one
MusicBrainz search a song, remembered for 90 days. Live, demo, remix, instrumental, acoustic
and session takes do not count, nor a recording whose length is more than 15% off. Songs
banked before this dating, and songs whose lookup failed (MusicBrainz busy), are caught up
at the start of each run, 200 at most, those with a preview first. A track's genre tags come from its ISRC recording's
ListenBrainz metadata; with a Last.fm key they come instead from the recording's own
MusicBrainz tags (returned by the same search) and the artist's Last.fm tags, counted only
when they name a MusicBrainz genre (`genres/musicbrainz-genres.txt`), and ListenBrainz is not
asked. On 24 songs from four genres the two gave the same genre for 22. A track that cannot be matched, or that lands in no genre playlist's genres and years,
or is heard, blocked or offered before, is not banked. Before any lookup, a track Deezer
lists is dropped when its title names a version ("Live", "Remastered") or the song is already
banked, heard, blocked or offered; one-step-out also skips
artists already banked; and an ISRC Deezer gives with the track (playlist items carry it) is
used without reading the full track record. A new candidate's preview is looked up once, at
intake, while a bucket it lands in is under its target; past that it is banked without one,
and a build that takes it looks it up then. A lane step that ran is remembered for 28 days and not repeated, and what it
found is banked as it goes, so a run cut short continues where it stopped. The bank's stock
does not see your library; an owned candidate is removed at the next refresh.

**The run's report.** `replenish` prints its statistics as JSON and logs them: per lane, the
steps run, songs banked, outside requests in all and per service, and seconds; requests per
Deezer endpoint and per Last.fm method (`calls`); and the wall time spent waiting on
MusicBrainz, ListenBrainz and preview lookups (`waitMs`), so a slow run shows where its time
went; and for the Last.fm lane, per step kind (`track`, `artist`, `tag`), where the songs
Last.fm returned stopped (an artist you know, too many plays, a song already banked or heard,
a limit, not on Deezer, no MusicBrainz recording, outside every playlist) and how many of
those banked landed in the bucket that asked (`lastfmFunnel`); and how many songs were dated
by their first release and how many of them moved to an earlier year or gained one
(`firstRelease`).

**Scores at intake.** With `SD_AI_REVIEW` on, the replenisher sends the banked candidates that
have no fit score for the playlist their genre resolves to, at most 300 a run, in one review
request; with `SD_AI_ENERGY_ORDER` on their energy is rated as well. These are the review's own
cached verdicts, so the weekly build reuses them and sends only what was never scored. A
verdict that moves a candidate to another genre is applied when a build next drafts it. A
score belongs to a recording, a playlist and the rules text the review was sent (every genre
definition, era rule and every playlist's name, genres, years, eras and brief): changing a
brief, an era, a playlist or a genre definition, or the model, makes every score ask again,
once. A playlist made by an `"auto"` entry is not replenished (its genres are chosen at each
refresh) and its scores are asked for at the build.

**Which lists read the bank:** the genre playlists only. Discover Weekly, Weekly Exploration,
Earlier picks and new releases lists keep their weekly gather.

## AI review

With `SD_AI_REVIEW=on` (see the README), the rules draft each genre playlist
`SD_AI_REVIEW_DEPTH` (3) times its `size`, with its eras in the same proportions, and Claude
reviews every drafted track in one request before anything is published. Its verdict on a
track is one of:

- **keep**: it belongs where the rules put it;
- **move**: it belongs in another genre definition;
- **drop**: it fits none of your playlists, is not the recording it claims to be (a cover or
  karaoke version), is holiday music, is a radio standard nearly everyone has heard, is a skit
  or interlude, is an alternate version (remaster, live, session, edit) of a well-known song,
  or has the genre tag but misses the playlist's character.

With each verdict comes a fit from 1 to 10: how well the track serves the playlist, against its
genres, `years`, `eras` and `brief`. The verdicts are applied playlist by playlist, in
definition order. A playlist is picked from the tracks the review left in its genres (and any
it had no verdict for, which rank as 5.5), best fit first and the rules' order between equals,
as [Eras](#eras) describes, up to its `size` and `SD_MAX_PER_ARTIST`. Then it takes tracks
moved to one of its genres from other playlists, when `SD_MAX_PER_ARTIST` allows, within its
`years` and below its eras' `max`. In a playlist already at its `size`, a moved track takes
the place of the lowest-ranked track the playlist drafted itself whose era keeps its share
without it (a track of the moved track's era, of no era, or of an era holding more than its
share); when there is none, the move is not taken. A track moved to a genre
with no playlist (Metal, when you have no Metal playlist) is left out, as is a dropped track.
A playlist that ends below its `minTracks` is not published. Tracks left out are free for
Weekly Exploration and Earlier picks.

The request describes the genre definitions above, the era rules in plain words and your
playlists with their genres, years, eras and briefs; a verdict is kept by recording and the
playlist it was drafted into, and reused in later refreshes until any of these, or the model,
changes (a new brief asks again about every track). Discover Weekly and new releases lists are
not reviewed.

## Worked examples

### A decade playlist

Rock of the 1970s, from two genres:

```json
{
  "playlists": [
    {
      "name": "Seventies Rock",
      "genres": ["Classic Rock", "Rock"],
      "years": { "from": 1970, "to": 1979 }
    },
    { "auto": "topGenres", "count": 3 }
  ]
}
```

### A subgenre split out

Shoegaze and dream pop leave Indie for a genre of their own. It goes before Indie, which would
otherwise take those names first, and gets a playlist:

```json
{
  "genreDefinitions": [
    { "name": "Shoegaze", "tags": ["shoegaze", "dream pop"], "before": "Indie" }
  ],
  "playlists": [
    { "genre": "Shoegaze", "minTracks": 10 },
    { "auto": "topGenres", "count": 4 }
  ]
}
```

### A merged "Chill"

Quiet music from several genres in one playlist, sharing tracks with the genre playlists:

```json
{
  "genreDefinitions": [
    { "name": "Ambient", "tags": ["ambient", "drone", "new age"], "before": "Electronic" }
  ],
  "playlists": [
    { "genre": "Folk" },
    { "name": "Chill", "genres": ["Ambient", "Folk", "Jazz"], "shared": true, "color": "#3B6E8F" }
  ]
}
```

## Checking a definition

`classify` shows where a record lands and why, using your configuration, without a refresh.
Give tags as `level: tag count, ...; level: ...`:

```
$ node dist/cli.js classify --tags "recording: pop 4, soft rock 2, ballad 1; release group: soft rock 2, rock 1, pop 1, pop rock 1; artist: rock 1" --year 1976 (given)
tags
  recording     pop 4 (Pop), soft rock 2 (Classic Rock), ballad 1 (no definition)
  release group soft rock 2 (Classic Rock), rock 1 (Rock, sides with a child), pop 1 (Pop), pop rock 1 (Pop)
  artist        rock 1 (Rock, sides with a child)
year 1976
votes (strongest tag per scope; recording x3, release group x2, artist x1)
  Pop             14  (sum 16)
  Classic Rock    13  (sum 13)
leader Pop
claimed by Classic Rock (from Pop: year 1976 is before 1990 and its own Classic Rock vote 10 is 71% of Pop's, at least 5%)
bucket Classic Rock
playlists Discover: Classic Rock, when Classic Rock is among your top 4 genres
```

A pop record whose Classic Rock vote is too small says so:

```
not claimed by Classic Rock: its own vote 3 is 2% of Pop's 151, under the 5% a claim needs (a bare parent tag siding with it does not count)
```

or a recording MBID, whose tags and year are read from ListenBrainz:

```
$ node dist/cli.js classify --mbid 57151267-3479-4173-96d2-01761c0761b8
```

`check-config` lists the playlists the configuration defines.

## An example setup

Seven genre playlists, in this order, at the default size and minimum, on the global
schedule (Monday 05:00), then new releases renamed and reset on Friday:

```json
{
  "playlists": [
    { "genre": "Classic Rock" },
    { "genre": "Hard Rock" },
    { "genre": "Rock" },
    { "genre": "Pop" },
    { "genre": "R&B and Soul" },
    { "genre": "Folk" },
    { "genre": "Hip Hop" },
    {
      "name": "Release Radar",
      "id": "pl-release-radar",
      "newReleases": {},
      "refresh": { "day": "fri" }
    }
  ]
}
```
