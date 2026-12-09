# Playlist covers

Playlist covers are drawn from a **template**: a folder holding an SVG file with placeholders,
a small JSON manifest, and the fonts and images the SVG uses. Song, album and artist covers are
the store artwork with the preview badge and do not use templates.

![The built-in templates](covers/contact-sheet.png)

## How a cover is drawn

1. `getCoverArt?id=pl-...&size=N` picks the template for the playlist: the per-playlist
   choice in `config.json`, else `SD_COVER_TEMPLATE` (or `covers.default`), else `duotone`.
2. The variant for `N` pixels is chosen (a compact SVG for phone list sizes, see
   [Variants](#variants)).
3. The playlist colour is worked out from the palette, and from it a readable text colour
   (`ink`) and a brighter `accent`.
4. The first distinct album covers of the playlist are fetched at the size the template shows
   them, and the manifest's photo treatments are applied with sharp.
5. Placeholders are filled. Every `<text>` element is replaced by vector outlines of its text,
   drawn from the template's fonts with opentype.js and fitted to its box. The finished SVG
   needs no installed fonts.
6. sharp rasterises the SVG (librsvg) at `N` pixels and encodes a JPEG.

Covers are cached under `/data/cache/covers`, inside the `SD_COVER_CACHE_MB` cap. The cache key
includes the template's version and a hash of its manifest and SVGs, the playlist, the refresh
that built it, and the size, so a new refresh or an edited template draws a new cover. Covers
are drawn on first request; two requests for the same cover share one render.

The playlist's `coverArt` value carries a version made from the same things (for example
`pl-discover-weekly_3f9a2c1e`), so clients that cache covers by id fetch the new picture after
a refresh or a template change. Track, album and artist covers carry a version of the badge
settings the same way. A change of template or badge also moves each playlist's `changed`
time, because clients fetch a playlist's entries again, with their new cover ids, only when it
moves. `getCoverArt` serves the current cover for any version of the
id, an old one or none.

## Choosing a template

| Setting                                                   | Effect                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------- |
| `SD_COVER_TEMPLATE=sleeve`                                | Every playlist uses `sleeve`.                              |
| `SD_COVER_TEMPLATE=none`                                  | Plain 2x2 mosaic of album covers with the preview badge.   |
| `SD_COVER_TEMPLATE=/data/my-templates/stamp`              | A template folder by path (any value containing a slash).  |
| `"covers": { "default": "mosaic" }` in `config.json`      | Same as the variable; the variable wins when both are set. |
| `"covers": { "playlists": { "discover-rock": { ... } } }` | Per playlist: `"template"` and/or `"color"` (`#rrggbb`).   |

Playlist keys are the playlist ids without `pl-`: `discover-weekly`, `discover-<genre>` (for
example `discover-r-b-and-soul`), `weekly-exploration`, `earlier-picks`.

A name is looked up in `/data/templates/<name>/` first, then among the built-ins, so a folder
named `duotone` there replaces the built-in one. Templates are reloaded when a file in their
folder changes; no restart is needed.

**Failures never break cover art.** A template that cannot be loaded (bad JSON, a missing font,
an unknown placeholder, a disallowed SVG feature) is logged once as an error naming the file
and the key, for example

```
ERROR covers: cover template problem, using the built-in "duotone" instead:
mine/template.json (fonts[0].file): file not found: fonts/Missing.ttf
```

and the built-in `duotone` is used. A template that loads but fails while drawing falls back to
the plain mosaic. `node dist/cli.js check-config` reports whether the configured template loads.

## The built-in templates

| Name      | Look                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `duotone` | Lead art in black and white, contrast stretched and tinted; lowercase title on a dark fade with a colour bar. The default. |
| `sleeve`  | A record sleeve in the playlist colour, lead art in a round window, rotated date line, large uppercase title.              |
| `mosaic`  | Four album covers with a colour label for the title and a dark date chip.                                                  |

They share the fonts in `templates/fonts/`: Bricolage Grotesque, Archivo (static ExtraBold,
Expanded ExtraBold and SemiCondensed Bold instances) and IBM Plex Mono, all under the SIL Open Font
License 1.1 (licence texts alongside). `npm run covers:preview` redraws the contact sheets in
`docs/covers/` from generated abstract art.

## Template folder

```
stamp/
  template.json        manifest (required)
  template.svg         the cover (required)
  template.small.svg   optional variant for small sizes
  fonts/               fonts the manifest lists
  grain.png            any image the SVG references
```

## Manifest reference

```jsonc
{
  "name": "Stamp", // required
  "description": "Blurred lead art behind a centred title.",
  "version": "1.0.0", // required; part of the cache key
  "author": "you",
  "license": "CC0-1.0",
  "size": 600, // design size: every SVG must have viewBox="0 0 600 600"
  "fonts": [],
  "art": {},
  "palette": {},
  "text": {},
  "variants": [],
}
```

Unknown keys are errors, so a misspelt key is reported instead of silently ignored.

### `fonts`

```json
[
  { "family": "Archivo Expanded", "file": "fonts/ArchivoExpanded-ExtraBold.ttf", "weight": 800 },
  { "family": "IBM Plex Mono", "file": "@fonts/IBMPlexMono-SemiBold.ttf", "weight": 600 }
]
```

`family` is the name text rules and `font-family` attributes use; `weight` (1 to 1000, default 400) and `style` (`normal` or `italic`) pick between files of one family. `file` is a TrueType
or OpenType file inside the template folder, or `@fonts/<file>` for a font shipped with the
server in `templates/fonts/`. Use static instances: a variable font is drawn at its default
instance only. Ship the font's licence with the template.

### `art`

```json
{ "source": "lead", "size": 600, "treatments": [{ "type": "grayscale" }] }
```

| Key          | Meaning                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------- |
| `source`     | `lead`: the first album cover, as `{{art.0}}`. `mosaic`: the first `count` distinct covers.  |
| `count`      | For `mosaic`, 1 to 4 (default 4). With fewer distinct covers, earlier ones are repeated.     |
| `size`       | Size of the largest art box in design units; art is fetched and embedded at that share of N. |
| `treatments` | Photo treatments, applied in order to each piece of art before it is embedded.               |

A playlist with no art gets a flat tile in a darker shade of the playlist colour.

Treatments:

| Treatment                                                                     | Effect                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{ "type": "grayscale" }`                                                     | Black and white.                                                                                                                                                         |
| `{ "type": "normalize", "lower": 1, "upper": 99 }`                            | Contrast stretch: the given percentiles become black and white.                                                                                                          |
| `{ "type": "exposure", "target": 0.5 }`                                       | A gamma curve that moves the mean brightness to `target` (0.05 to 0.95), keeping black and white points. Use it after `normalize` so dark covers keep a visible subject. |
| `{ "type": "blur", "sigma": 12 }`                                             | Gaussian blur; `sigma` is in design units (scaled to the output size).                                                                                                   |
| `{ "type": "saturate", "amount": 0.85 }`                                      | Saturation multiplier (0 is grey, 1 unchanged).                                                                                                                          |
| `{ "type": "tint", "color": "{{color}}", "blend": "multiply", "opacity": 1 }` | A flat colour blended over the art: `multiply`, `screen`, `overlay` or `soft-light`.                                                                                     |
| `{ "type": "duotone", "shadow": "#1B1F3A", "highlight": "#F2C14E" }`          | Maps black to `shadow` and white to `highlight`.                                                                                                                         |

Colours in treatments (and nowhere else in the manifest) may be written as `#rrggbb`, a name
from `palette.colors`, `{{color}}`, `{{ink}}`, `{{accent}}`, or `mix(a, b, t)` of two of those
(`mix({{color}}, #FFFFFF, 0.15)` is the playlist colour lightened by 15%).

Photo effects belong here rather than in the SVG. librsvg does render SVG filters and
`mix-blend-mode`, but `normalize` and `exposure` need the image's own histogram, and treating
the pixels once keeps the SVG small and the look identical at every size.

### `palette`

```json
{
  "default": "auto",
  "auto": { "saturation": [0.35, 0.7], "lightness": [0.3, 0.48] },
  "colors": { "ember": "#C63A22" },
  "genres": { "Rock": "ember", "Folk": "#66763A" },
  "playlists": { "discover-weekly": "#8C8F99" },
  "ink": { "light": "#FFFFFF", "dark": "#101010" }
}
```

The playlist colour (`{{color}}`) is, in order: the `color` set for the playlist in
`config.json` (under `covers.playlists`, or on its definition in `playlists`);
`playlists[<key>]`; `genres[<genre>]` (genre playlists, matched without regard to case);
`default`. With `"auto"` (the default), a playlist the palette does not name, such as your own
"Chill" or a genre you defined, takes one of the `genres` colours chosen by its id, so it keeps
that colour every week. Only when `genres` is empty does `"auto"` take the dominant colour of
the lead art, pulling its saturation and lightness into the `auto` ranges (0 to 1) so a
near-white or near-black cover still gives a usable colour. Values may be `#rrggbb` or a name
from `colors`.

`{{ink}}` is whichever of `ink.light` and `ink.dark` has the higher contrast with the playlist
colour. Without `ink`, the two are near-white and near-black tinted with the playlist colour.
`{{accent}}` is a brighter, more saturated version of the playlist colour, for thin details.

### `text`

Rules for `<text>` elements, by their `id`:

```json
{
  "title": {
    "font": "Archivo Expanded",
    "weight": 800,
    "maxSize": 72,
    "minSize": 40,
    "maxLines": 2,
    "width": 380,
    "lineHeight": 0.95,
    "letterSpacing": -0.02,
    "transform": "uppercase",
    "anchor": "first-baseline"
  }
}
```

| Key                       | Meaning                                                                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `font`, `weight`, `style` | Which manifest font draws the text.                                                                                                                                                                  |
| `size`                    | A fixed size in design units. Or give `maxSize` and `minSize` to fit.                                                                                                                                |
| `maxSize`, `minSize`      | The text is set as large as fits, from `maxSize` down to `minSize` in half-unit steps.                                                                                                               |
| `width`                   | The box width in design units. Without it the text is one line at `size` (or `maxSize`) and is never wrapped or shrunk.                                                                              |
| `maxLines`                | Lines the text may wrap to (default 1).                                                                                                                                                              |
| `lineHeight`              | Distance between baselines as a multiple of the size (default 1.1).                                                                                                                                  |
| `letterSpacing`           | Extra space after each character in em (`-0.03` tightens; default 0).                                                                                                                                |
| `transform`               | `none`, `uppercase` or `lowercase`.                                                                                                                                                                  |
| `anchor`                  | What the element's `y` is: the first line's baseline (`first-baseline`, default; text grows down) or the last line's (`last-baseline`; text grows up, for titles at the bottom).                     |
| `above`, `gap`            | Stack this element on another: its `y` is ignored and its last baseline goes `gap` units above the top of the capitals of the other element's first line. For an eyebrow over a title that may wrap. |

**Text fitting.** Words are wrapped greedily into lines no wider than `width`, measured with
the font's own advance widths and kerning. The largest size from `maxSize` down at which the
text fits in `maxLines` lines wins. If even `minSize` does not fit (a single very long word,
or too many words), the text is set at `minSize` and the last line is cut with an ellipsis, so
text never leaves its box. In the built-ins "R&B and Soul" and "Hip Hop" wrap to two lines at
a larger size rather than one smaller line.

### Variants

A phone shows covers at about 56 dp in lists (around 112 to 170 pixels), 160 dp on home cards
and full width on a playlist page, and clients ask for a matching `size`. Small type that reads
well at 600 pixels is a smudge at 112, so a template can have a compact layout.

Not every client asks for the size it shows. Symfonium, for one, fetches a playlist cover once
(with no `size` or a large one) and scales it down itself to a list thumbnail of about 126
pixels. The main layout has to survive that too: the built-ins set the title so a single genre
word spans most of the width (duotone 84 to 150 units on the 600 canvas, sleeve 60 to 150,
mosaic 50 to 88, two lines at most) and keep only the eyebrow and date small. Check a design
by rendering it at 600 and shrinking that image to 126 pixels, not only by rendering at 126.
The request log shows which `id` and `size` each client asks for.

```json
"variants": [
  { "maxSize": 200, "svg": "template.small.svg", "text": { "title": { "maxSize": 110, "width": 440 } } }
]
```

The first variant whose `maxSize` is at least the requested size is used; `template.svg` covers
everything larger. `text` overrides keys of the main rules for that variant. Without a
`variants` key, `template.small.svg` (if present) is used up to 200 pixels and
`template.medium.svg` up to 480. The built-in small variants drop the eyebrow and date and set
the title as large as fits.

## Writing the SVG

Draw the cover in any editor at the manifest's `size` (600 x 600 by default) and export plain
SVG. The root element needs `viewBox="0 0 600 600"`; `width` and `height` are replaced by the
output size.

### Placeholders

| Placeholder                          | Value                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------- |
| `{{title}}`                          | `Weekly`, `Rock`, `R&B and Soul`, `Exploration`, `Earlier picks`       |
| `{{eyebrow}}`                        | `Discover` (`ListenBrainz` for Weekly Exploration)                     |
| `{{name}}`                           | The full playlist name, such as `Discover: Rock`                       |
| `{{genre}}`                          | The genre of a genre playlist, else empty                              |
| `{{count}}`                          | Number of tracks                                                       |
| `{{date}}`                           | Build date, `Dec 7` (server time zone, `TZ`)                           |
| `{{month}}`, `{{day}}`               | `Dec` and `7`                                                          |
| `{{week}}`, `{{year}}`               | ISO week number and year of the build                                  |
| `{{color}}`, `{{ink}}`, `{{accent}}` | `#RRGGBB` colours (see [`palette`](#palette)); usable in any attribute |
| `{{art.0}}` to `{{art.3}}`           | Album art as embedded `data:` images, for `<image href="...">`         |

Text placeholders are meant for `<text>` elements, where they become outlines. Used anywhere
else (a `<title>`, an attribute) they are XML-escaped. An unknown placeholder is an error.

### Text boxes

Leave the text as text when exporting (do not convert it to outlines). One `<text>` element is
one box:

```svg
<text id="title" x="32" y="548" fill="{{ink}}" text-anchor="start">{{title}}</text>
```

- `id` links the element to its rule in the manifest's `text`. An element without a rule uses
  its own `font-family`, `font-size`, `font-weight`, `letter-spacing` and `text-transform`
  (as attributes or in `style`), on one line.
- `x` and `y` place the baseline, as in SVG; `text-anchor` (`start`, `middle`, `end`) aligns
  each line to `x`.
- `fill`, `opacity`, `transform` (for example `rotate(90)`), `filter` and `clip-path` are kept.
- Editors that wrap the text in a `<tspan>` (Inkscape, Illustrator) are fine: the position and
  style of the first `<tspan>` are used and the text of all of them is joined. Line breaks come
  from fitting, not from the editor.
- An element whose text is empty after substitution is left out.

### What an SVG may not contain

Templates come from users, so the SVG is checked when it loads. Refused: `<!DOCTYPE>` and
entity declarations, `<script>`, `<foreignObject>`, `on...` event attributes, style sheet
references and `@import`, `url(...)` other than `url(#id)`, and any `href` other than a
`#fragment`, a `data:image/...` URI, `{{art.N}}`, or a PNG, JPEG or WebP file inside the
template folder (which is embedded when the template loads). Paths that leave the folder,
absolute paths and remote URLs are refused. SVG files are limited to 2 MB.

Gradients, masks, clip paths, patterns, SVG filters and `mix-blend-mode` all render.

## Worked example: a stamp

This builds a template with the lead art blurred behind a colour disc and a centred title.

**1. The folder.** Create `/data/templates/stamp/` and copy a font into `fonts/` with its
licence (here Archivo Expanded from `templates/fonts/`; IBM Plex Mono is used from the server
with `@fonts/`).

**2. `template.json`:**

```json
{
  "name": "Stamp",
  "description": "Blurred lead art behind a centred title on a colour disc.",
  "version": "1.0.0",
  "author": "you",
  "license": "CC0-1.0",
  "size": 600,
  "fonts": [
    { "family": "Archivo Expanded", "file": "fonts/ArchivoExpanded-ExtraBold.ttf", "weight": 800 },
    { "family": "IBM Plex Mono", "file": "@fonts/IBMPlexMono-SemiBold.ttf", "weight": 600 }
  ],
  "art": {
    "source": "lead",
    "size": 600,
    "treatments": [
      { "type": "blur", "sigma": 18 },
      { "type": "tint", "color": "{{color}}", "blend": "soft-light", "opacity": 0.8 }
    ]
  },
  "palette": { "default": "auto", "genres": { "Jazz": "#B8722C" } },
  "text": {
    "title": {
      "font": "Archivo Expanded",
      "weight": 800,
      "maxSize": 72,
      "minSize": 40,
      "maxLines": 2,
      "width": 380,
      "lineHeight": 0.95,
      "transform": "uppercase"
    },
    "eyebrow": {
      "font": "IBM Plex Mono",
      "weight": 600,
      "size": 20,
      "letterSpacing": 0.12,
      "transform": "uppercase",
      "above": "title",
      "gap": 18
    }
  },
  "variants": [
    {
      "maxSize": 200,
      "svg": "template.small.svg",
      "text": { "title": { "maxSize": 110, "width": 440 } }
    }
  ]
}
```

**3. `template.svg`.** The title's first baseline sits at y 320 and grows down; the eyebrow
stacks above it however many lines the title takes; the count line has no rule, so its
attributes set its font.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600">
  <image href="{{art.0}}" width="600" height="600" preserveAspectRatio="xMidYMid slice"/>
  <circle cx="300" cy="300" r="230" fill="{{color}}"/>
  <text id="eyebrow" x="300" y="0" text-anchor="middle" fill="{{ink}}" opacity="0.8">{{eyebrow}} · {{date}}</text>
  <text id="title" x="300" y="320" text-anchor="middle" fill="{{ink}}">{{title}}</text>
  <text x="300" y="430" text-anchor="middle" font-family="IBM Plex Mono" font-size="18" fill="{{ink}}">{{count}} previews</text>
</svg>
```

**4. `template.small.svg`**, for list rows: a bigger disc and the title alone.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600">
  <image href="{{art.0}}" width="600" height="600" preserveAspectRatio="xMidYMid slice"/>
  <circle cx="300" cy="300" r="260" fill="{{color}}"/>
  <text id="title" x="300" y="330" text-anchor="middle" fill="{{ink}}">{{title}}</text>
</svg>
```

**5. Try it** with sample art, at a large and a list size, and look at the files:

```sh
node dist/cli.js cover --sample --template /data/templates/stamp --playlist discover-r-b-and-soul --size 600 --out stamp-600.png
node dist/cli.js cover --sample --template /data/templates/stamp --playlist discover-r-b-and-soul --size 112 --out stamp-112.png
```

In Docker, prefix the commands with `docker exec subsonic-discover`. A mistake is reported
with the file and key, and the command exits with status 2:

```
template error: stamp/template.json (text.title.font): "Archivo" is not one of the template's fonts
```

**6. Use it** against your real playlists, then switch it on:

```sh
node dist/cli.js cover --template stamp --playlist discover-weekly --out weekly.png
```

```sh
SD_COVER_TEMPLATE=stamp
```

Changing the template changes every playlist's `coverArt` id, so clients show the new design
at their next sync.

## Command line

```
node dist/cli.js cover [--template NAME|PATH] [--playlist ID] [--size N] [--out FILE] [--sample]
```

| Option       | Meaning                                                                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--template` | A template name or folder; default the configured one. `none` draws the plain mosaic.                                                                                                                           |
| `--playlist` | Playlist id with or without `pl-`; default the first playlist (with `--sample`, one of `discover-weekly`, `discover-rock`, `discover-folk`, `discover-hip-hop`, `discover-r-b-and-soul`, `weekly-exploration`). |
| `--size`     | 32 to 1500 pixels, default 600.                                                                                                                                                                                 |
| `--out`      | Output file; `.png` writes PNG, anything else JPEG. Default `cover-<playlist>-<template>.png`.                                                                                                                  |
| `--sample`   | Use generated abstract art and a sample playlist instead of the catalog; needs no data.                                                                                                                         |

Without `--sample` the command reads the catalog in the data directory and fetches artwork like
the server does; it does not write to the cover cache.
