import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp, { type Sharp } from 'sharp';

import type { Catalog } from '../src/catalog/store.ts';
import type { Playlist, Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { dominantColor } from '../src/covers/art.ts';
import { clampColor, contrast, defaultInks, pickInk, toHsl } from '../src/covers/color.ts';
import { baseColor, renderTemplate, variantFor } from '../src/covers/render.ts';
import { samplePlaylist } from '../src/covers/sample.ts';
import { playlistSubject } from '../src/covers/subject.ts';
import { fillSvg } from '../src/covers/svg.ts';
import {
  builtinTemplatesDir,
  loadTemplate,
  TemplateError,
  type Template,
} from '../src/covers/template.ts';
import { TemplateStore } from '../src/covers/templates.ts';
import { fitText, loadFont, type TextRule } from '../src/covers/text.ts';
import { setLogSink } from '../src/log.ts';
import { CoverService } from '../src/subsonic/cover.ts';
import { HostAllowlist } from '../src/upstream.ts';

const logged: string[] = [];
setLogSink((line) => logged.push(line));

const root = mkdtempSync(path.join(tmpdir(), 'sd-covers-'));
after(() => rmSync(root, { recursive: true, force: true }));
const builtin = (name: string) => path.join(builtinTemplatesDir(), name);

/** A copy of a built-in template that a test can break. */
function copyTemplate(name: string, as: string): string {
  const dir = path.join(root, `${as}-${Math.random().toString(36).slice(2, 8)}`, as);
  mkdirSync(path.dirname(dir), { recursive: true });
  cpSync(builtin(name), dir, { recursive: true });
  return dir;
}

function editManifest(dir: string, edit: (manifest: Record<string, unknown>) => void): void {
  const file = path.join(dir, 'template.json');
  const manifest = JSON.parse(readFileSyncUtf8(file)) as Record<string, unknown>;
  edit(manifest);
  writeFileSync(file, JSON.stringify(manifest));
}

function readFileSyncUtf8(file: string): string {
  return readFileSync(file, 'utf8');
}

function brokenWith(dir: string, pattern: RegExp, key?: string) {
  assert.throws(
    () => loadTemplate(dir),
    (error: unknown) => {
      assert.ok(error instanceof TemplateError, `expected TemplateError, got ${String(error)}`);
      assert.match(error.message, pattern);
      if (key) {
        assert.equal(error.key, key);
      }
      return true;
    },
  );
}

test('the built-in templates load and declare their metadata', () => {
  for (const name of ['duotone', 'sleeve', 'mosaic']) {
    const template = loadTemplate(builtin(name));
    assert.equal(template.id, name);
    assert.ok(template.name && template.version && template.license);
    assert.ok(template.fonts.length >= 2);
    assert.ok(template.variants.length >= 2, 'each built-in has a small variant');
  }
});

test('manifest problems name the file and key', () => {
  const json = copyTemplate('duotone', 'badjson');
  writeFileSync(path.join(json, 'template.json'), '{ "name": ');
  brokenWith(json, /badjson[/\\]template\.json.*not valid JSON/);

  const unknownKey = copyTemplate('duotone', 'unknownkey');
  editManifest(unknownKey, (manifest) => {
    manifest.colour = 'red';
  });
  brokenWith(unknownKey, /unknown key/, 'colour');

  const font = copyTemplate('duotone', 'missingfont');
  editManifest(font, (manifest) => {
    (manifest.fonts as Array<Record<string, unknown>>)[0]!.file = 'fonts/Missing.ttf';
  });
  brokenWith(font, /file not found: fonts\/Missing\.ttf/, 'fonts[0].file');

  const color = copyTemplate('duotone', 'badcolor');
  editManifest(color, (manifest) => {
    (manifest.palette as Record<string, Record<string, string>>).genres!.Rock = 'reddish';
  });
  brokenWith(color, /#rrggbb/, 'palette.genres.Rock');

  const family = copyTemplate('duotone', 'badfamily');
  editManifest(family, (manifest) => {
    (manifest.text as Record<string, Record<string, unknown>>).title!.font = 'Comic Sans';
  });
  brokenWith(family, /not one of the template's fonts/, 'text.title.font');

  const treatment = copyTemplate('duotone', 'badtreatment');
  editManifest(treatment, (manifest) => {
    (manifest.art as Record<string, unknown>).treatments = [{ type: 'sepia' }];
  });
  brokenWith(treatment, /must be one of/, 'art.treatments[0].type');

  const stacked = copyTemplate('sleeve', 'badabove');
  editManifest(stacked, (manifest) => {
    (manifest.text as Record<string, Record<string, unknown>>).eyebrow!.above = 'subtitle';
  });
  brokenWith(stacked, /not the id of another <text>/, 'text.eyebrow.above');
});

test('template SVGs: unknown placeholders and unsafe content are refused', () => {
  const svgFile = (dir: string) => path.join(dir, 'template.svg');
  const cases: Array<[string, (svg: string) => string, RegExp]> = [
    [
      'placeholder',
      (svg) => svg.replace('{{title}}', '{{titel}}'),
      /\{\{titel\}\}.*unknown placeholder/,
    ],
    ['script', (svg) => svg.replace('</svg>', '<script>alert(1)</script></svg>'), /<script>/],
    [
      'foreign',
      (svg) => svg.replace('</svg>', '<foreignObject><div/></foreignObject></svg>'),
      /foreignObject/,
    ],
    [
      'entity',
      (svg) =>
        `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${svg}`,
      /DOCTYPE/,
    ],
    [
      'remote',
      (svg) => svg.replace('</svg>', '<image href="https://example.com/a.png"/></svg>'),
      /not allowed/,
    ],
    [
      'outside',
      (svg) => svg.replace('</svg>', '<image href="../../outside.png"/></svg>'),
      /inside the template folder|not allowed/,
    ],
    [
      'cssurl',
      (svg) => svg.replace('</svg>', '<rect style="fill:url(http://example.com/x)"/></svg>'),
      /only url\(#id\)/,
    ],
    ['handler', (svg) => svg.replace('<rect ', '<rect onload="x()" '), /event handler/],
    ['viewbox', (svg) => svg.replace('viewBox="0 0 600 600"', 'viewBox="0 0 300 300"'), /viewBox/],
  ];
  for (const [name, edit, pattern] of cases) {
    const dir = copyTemplate('duotone', `svg-${name}`);
    const original = readFileSyncUtf8(svgFile(dir));
    writeFileSync(svgFile(dir), edit(original));
    brokenWith(dir, pattern);
  }
});

test('an image file inside the template folder is inlined as a data URI', async () => {
  const dir = copyTemplate('duotone', 'localimage');
  await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff0000' } })
    .png()
    .toFile(path.join(dir, 'grain.png'));
  const file = path.join(dir, 'template.svg');
  writeFileSync(
    file,
    readFileSyncUtf8(file).replace(
      '</svg>',
      '<image href="grain.png" width="10" height="10"/></svg>',
    ),
  );
  const template = loadTemplate(dir);
  const source = template.variants.at(-1)!.source;
  assert.match(source, /href="data:image\/png;base64,/);
  assert.doesNotMatch(source, /grain\.png/);
});

const sampleValues = {
  text: {
    month: 'Dec',
    day: '7',
    title: 'Rock',
    eyebrow: 'Discover',
    name: 'Discover: Rock',
    genre: 'Rock',
    count: '20',
    date: 'Dec 7',
    week: '50',
    year: '2026',
  },
  colors: { color: '#C63A22', ink: '#FBEFE6', accent: '#E8553B' },
  art: ['data:image/png;base64,AAAA'],
};

test('placeholders: text becomes paths, colours and art are substituted, the rest is escaped', () => {
  const template = loadTemplate(builtin('duotone'));
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600"><title>{{name}}</title>' +
    '<rect fill="{{color}}"/><image href="{{art.0}}"/>' +
    '<text x="10" y="50" font-family="IBM Plex Mono" font-size="20" fill="{{ink}}">{{title}}</text></svg>';
  const hostile = {
    ...sampleValues,
    text: { ...sampleValues.text, title: '</text><script>x</script>', name: 'A & <B>' },
  };
  const out = fillSvg(svg, hostile, {}, template.fonts, 320);
  assert.match(out, /<title>A &amp; &lt;B&gt;<\/title>/);
  assert.match(out, /fill="#C63A22"/);
  assert.match(out, /href="data:image\/png;base64,AAAA"/);
  assert.doesNotMatch(out, /<script|<text/);
  assert.match(out, /<g fill="#FBEFE6"><path d="M/);
  assert.match(out, /width="320" height="320"/);
  assert.doesNotMatch(out, /NaN/);
});

test('a <text> written by a design tool, with a <tspan>, is read', () => {
  const template = loadTemplate(builtin('duotone'));
  const svg =
    '<svg viewBox="0 0 600 600"><text id="x" style="font-size:30px;font-family:\'IBM Plex Mono\';fill:#123456">' +
    '<tspan x="40" y="90">{{genre}}</tspan></text></svg>';
  const out = fillSvg(svg, sampleValues, {}, template.fonts, 600);
  const first = /<path d="M([\d.]+) ([\d.]+)/.exec(out);
  assert.ok(first, out.slice(0, 200));
  assert.ok(Number(first[1]) >= 40 && Number(first[1]) < 60, `x ${first[1]}`);
  assert.ok(Number(first[2]) > 60 && Number(first[2]) <= 92, `y ${first[2]}`);
});

test('ink: the readable one of light and dark is chosen', () => {
  assert.equal(pickInk('#FFFFFF', '#FAFAFA', '#111111'), '#111111');
  assert.equal(pickInk('#141516', '#FAFAFA', '#111111'), '#FAFAFA');
  const template = loadTemplate(builtin('sleeve'));
  for (const [genre, color] of Object.entries(template.palette.genres)) {
    const inks = defaultInks(color);
    const ink = pickInk(color, inks.light, inks.dark);
    assert.ok(contrast(color, ink) >= 4.5, `${genre} ${color} on ${ink}: ${contrast(color, ink)}`);
  }
});

test('auto colour: the dominant colour is clamped to a readable range', async () => {
  const white = await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#FFFFFF' },
  })
    .png()
    .toBuffer();
  const color = await dominantColor(white, [0.35, 0.7], [0.3, 0.48]);
  const hsl = toHsl(color);
  assert.ok(hsl.l <= 0.481 && hsl.l >= 0.299, color);
  const neon = clampColor('#00FF66', [0.35, 0.7], [0.3, 0.48]);
  assert.ok(toHsl(neon).s <= 0.701, neon);
  assert.ok(toHsl(neon).l <= 0.481, neon);
});

const titleRule: TextRule = {
  font: 'Bricolage Grotesque',
  weight: 800,
  style: 'normal',
  maxSize: 96,
  minSize: 58,
  maxLines: 2,
  width: 536,
  lineHeight: 0.88,
  letterSpacing: -0.035,
  transform: 'lowercase',
  anchor: 'last-baseline',
};

test('text fitting: short titles get the largest size, long ones wrap or shrink within the box', () => {
  const font = loadFont(
    path.join(builtinTemplatesDir(), 'fonts', 'BricolageGrotesque-ExtraBold.ttf'),
  );
  const width = (line: string, size: number) =>
    font.getAdvanceWidth(line, size, { kerning: true, letterSpacing: titleRule.letterSpacing }) -
    titleRule.letterSpacing * size;
  const short = fitText(font, 'Rock', titleRule);
  assert.deepEqual(short, { size: 96, lines: ['rock'] });

  const long = fitText(font, 'R&B and Soul', titleRule);
  assert.ok(long.lines.length <= 2);
  for (const line of long.lines) {
    assert.ok(width(line, long.size) <= 536, `${line} at ${long.size}`);
  }

  const oneLine = fitText(font, 'Contemporary Christian and Gospel', { ...titleRule, maxLines: 1 });
  assert.equal(oneLine.size, 58);
  assert.equal(oneLine.lines.length, 1);
  assert.ok(oneLine.lines[0]!.endsWith('…'), oneLine.lines[0]);
  assert.ok(width(oneLine.lines[0]!, 58) <= 536);
});

test('variants: a phone list size gets the small layout, larger sizes the full one', () => {
  const template = loadTemplate(builtin('duotone'));
  assert.equal(variantFor(template, 112).svg, 'template.small.svg');
  assert.equal(variantFor(template, 200).svg, 'template.small.svg');
  assert.equal(variantFor(template, 320).svg, 'template.svg');
  assert.equal(variantFor(template, 1200).svg, 'template.svg');
  // The small layout has no eyebrow.
  assert.doesNotMatch(variantFor(template, 112).source, /\{\{eyebrow\}\}/);
});

test('every built-in renders a JPEG of the requested size', async () => {
  const sample = await samplePlaylist('discover-r-b-and-soul', 300);
  for (const name of ['duotone', 'sleeve', 'mosaic']) {
    const template = loadTemplate(builtin(name));
    for (const size of [112, 320, 1200]) {
      const image = await renderTemplate(template, sample.subject, sample.art, size);
      const meta = await sharp(image).metadata();
      assert.equal(meta.format, 'jpeg', `${name} ${size}`);
      assert.equal(meta.width, size);
      assert.equal(meta.height, size);
    }
  }
  // No art at all still draws a cover.
  const empty = await renderTemplate(loadTemplate(builtin('mosaic')), sample.subject, [], 200);
  assert.equal((await sharp(empty).metadata()).width, 200);
});

test('a broken or unknown template falls back to the built-in default and is logged once', () => {
  const userDir = path.join(root, 'user-templates');
  const broken = path.join(userDir, 'mine');
  cpSync(builtin('sleeve'), broken, { recursive: true });
  writeFileSync(path.join(broken, 'template.json'), '{ nope');
  const store = new TemplateStore(userDir);
  logged.length = 0;
  const first = store.resolve('mine') as Template;
  const second = store.resolve('mine') as Template;
  assert.equal(first.id, 'duotone');
  assert.equal(second.id, 'duotone');
  const errors = logged.filter((line) => line.includes('mine'));
  assert.equal(errors.length, 1, logged.join('\n'));
  assert.match(errors[0]!, /mine[/\\]template\.json/);
  assert.equal(store.resolve('missing-one')?.id, 'duotone');
  assert.equal(store.resolve('none'), null);
});

test('a user template with a built-in name wins over the built-in', () => {
  const userDir = path.join(root, 'override-templates');
  const dir = path.join(userDir, 'duotone');
  cpSync(builtin('duotone'), dir, { recursive: true });
  editManifest(dir, (manifest) => {
    manifest.name = 'My duotone';
  });
  assert.equal(new TemplateStore(userDir).resolve('duotone')?.name, 'My duotone');
});

function fakeCatalog(cycleId: number, playlist: Playlist, track: Track): Catalog {
  return {
    cycle: {
      id: cycleId,
      finishedAt: Date.UTC(2026, 11, 7, 12),
      playlists: [playlist],
      stats: null,
    },
    playlists: [playlist],
    playlist: (id: string) => (id === playlist.id ? playlist : undefined),
    song: (id: string) => (id === track.id ? track : undefined),
    album: () => undefined,
    artist: () => undefined,
  } as unknown as Catalog;
}

test('playlist covers: cache key follows the refresh, two requests render once, broken templates still draw', async () => {
  const cacheDir = mkdtempSync(path.join(root, 'cache-'));
  const userDir = path.join(root, 'cache-templates');
  const playlist: Playlist = {
    id: 'pl-discover-rock',
    name: 'Discover: Rock',
    comment: '',
    trackIds: ['tr-1'],
  };
  const track = { id: 'tr-1', artworkUrl: null } as unknown as Track;
  const service = new CoverService({
    cacheDir,
    cacheMb: 50,
    badge: true,
    badgePosition: 'bottom-left',
    previewSeconds: 30,
    hosts: new HostAllowlist([]),
    covers: { template: 'duotone', playlists: { 'discover-rock': { color: '#225588' } } },
    templates: new TemplateStore(userDir),
  });
  let renders = 0;
  const original = (
    service as unknown as { renderPlaylist: (...args: unknown[]) => Promise<Buffer> }
  ).renderPlaylist;
  (service as unknown as { renderPlaylist: unknown }).renderPlaylist = function (
    this: unknown,
    ...args: unknown[]
  ) {
    renders += 1;
    return original.apply(this, args);
  };
  const [a, b] = await Promise.all([
    service.cover(fakeCatalog(1, playlist, track), playlist.id, 160, () => null),
    service.cover(fakeCatalog(1, playlist, track), playlist.id, 160, () => null),
  ]);
  assert.equal(renders, 1);
  assert.ok(a && b && a.equals(b));
  assert.equal(readdirSync(cacheDir).length, 1);
  // The configured blue is used rather than the template's red for Rock.
  const { dominant } = await sharp(a).stats();
  assert.ok(dominant.b > dominant.r, JSON.stringify(dominant));

  await service.cover(fakeCatalog(2, playlist, track), playlist.id, 160, () => null);
  assert.equal(readdirSync(cacheDir).length, 2, 'a new refresh id is a new cache entry');
  assert.equal(renders, 2);

  // A template that loads but fails to render still yields a cover (the plain mosaic).
  (service as unknown as { renderPlaylist: unknown }).renderPlaylist = original;
  const failing = new CoverService({
    cacheDir,
    cacheMb: 50,
    badge: false,
    badgePosition: 'bottom-left',
    previewSeconds: 30,
    hosts: new HostAllowlist([]),
    covers: { template: 'duotone', playlists: {} },
    templates: new TemplateStore(userDir),
  });
  // The first JPEG encode (inside the template render) fails; the mosaic fallback's succeeds.
  const realJpeg = sharp.prototype.jpeg;
  let calls = 0;
  sharp.prototype.jpeg = function (this: Sharp, ...args: Parameters<Sharp['jpeg']>) {
    calls += 1;
    if (calls === 1) {
      throw new Error('simulated render failure');
    }
    return realJpeg.apply(this, args);
  };
  try {
    const image = await failing.cover(
      fakeCatalog(3, playlist, track),
      playlist.id,
      120,
      () => null,
    );
    assert.ok(image && image[0] === 0xff && image[1] === 0xd8);
  } finally {
    sharp.prototype.jpeg = realJpeg;
  }
});

test('playlist subjects: eyebrow and title come from the playlist', () => {
  const at = Date.UTC(2026, 11, 7, 12);
  const genre = playlistSubject(
    {
      id: 'pl-discover-r-b-and-soul',
      name: 'Discover: R&B and Soul',
      comment: '',
      trackIds: ['a', 'b'],
    },
    at,
  );
  assert.deepEqual(
    [genre.eyebrow, genre.title, genre.genre, genre.count, genre.key],
    ['Discover', 'R&B and Soul', 'R&B and Soul', 2, 'discover-r-b-and-soul'],
  );
  const weekly = playlistSubject(
    { id: 'pl-discover-weekly', name: 'Discover Weekly', comment: '', trackIds: [] },
    at,
  );
  assert.deepEqual([weekly.eyebrow, weekly.title, weekly.genre], ['Discover', 'Weekly', null]);
  const exploration = playlistSubject(
    { id: 'pl-weekly-exploration', name: 'Weekly Exploration', comment: '', trackIds: [] },
    at,
  );
  assert.equal(exploration.eyebrow, 'ListenBrainz');
});

test('config: SD_COVER_TEMPLATE and the covers section', () => {
  const dir = mkdtempSync(path.join(root, 'config-'));
  const file = path.join(dir, 'config.json');
  writeFileSync(
    file,
    JSON.stringify({
      covers: {
        default: 'sleeve',
        playlists: { 'pl-discover-rock': { template: 'mosaic', color: '#123456' } },
      },
    }),
  );
  const fromFile = loadConfig({ SD_DATA_DIR: dir });
  assert.equal(fromFile.covers.template, 'sleeve');
  assert.deepEqual(fromFile.covers.playlists['discover-rock'], {
    template: 'mosaic',
    color: '#123456',
  });
  assert.equal(loadConfig({ SD_DATA_DIR: dir, SD_COVER_TEMPLATE: 'none' }).covers.template, 'none');
  assert.equal(loadConfig({ SD_DATA_DIR: path.join(dir, 'nothing') }).covers.template, 'duotone');
  writeFileSync(file, JSON.stringify({ covers: { playlists: { rock: { color: 'red' } } } }));
  assert.throws(() => loadConfig({ SD_DATA_DIR: dir }), /covers\.playlists\.rock\.color/);
});

test('cli: cover --sample writes a PNG; a broken template exits 2 naming the key', async () => {
  const { spawnSync } = await import('node:child_process');
  const dataDir = mkdtempSync(path.join(root, 'cli-'));
  const out = path.join(dataDir, 'sample.png');
  const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
  const env = { PATH: process.env.PATH, SD_DATA_DIR: dataDir };
  const ok = spawnSync(
    process.execPath,
    [cli, 'cover', '--sample', '--template', 'mosaic', '--size', '240', '--out', out],
    { env, encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr);
  const meta = await sharp(out).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['png', 240, 240]);

  const broken = copyTemplate('duotone', 'clibroken');
  editManifest(broken, (manifest) => {
    (manifest.text as Record<string, Record<string, unknown>>).title!.font = 'Archivo';
  });
  const bad = spawnSync(process.execPath, [cli, 'cover', '--sample', '--template', broken], {
    env,
    encoding: 'utf8',
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /clibroken[/\\]template\.json \(text\.title\.font\)/);
});

test('a playlist the palette does not name gets the same colour every week', async () => {
  const template = loadTemplate(path.join(builtinTemplatesDir(), 'duotone'));
  const subject = (key: string, genre: string | null) => ({
    key,
    name: genre ? `Discover: ${genre}` : 'Chill',
    eyebrow: 'Discover',
    title: genre ?? 'Chill',
    genre,
    count: 20,
    date: new Date(0),
  });
  const art = (color: string) =>
    sharp({ create: { width: 8, height: 8, channels: 3, background: color } })
      .png()
      .toBuffer();
  const [red, blue] = await Promise.all([art('#cc2222'), art('#2222cc')]);
  for (const s of [
    subject('chill', null),
    subject('release-radar', null),
    subject('discover-city-pop', 'City Pop'),
  ]) {
    const first = await baseColor(template, s, red);
    assert.equal(await baseColor(template, s, blue), first, `${s.key} changed with the art`);
    assert.ok(Object.values(template.palette.genres).includes(first), first);
  }
  // The split rock buckets have colours of their own.
  for (const genre of ['Hard Rock', 'Classic Rock']) {
    assert.ok(template.palette.genres[genre], genre);
  }
});
