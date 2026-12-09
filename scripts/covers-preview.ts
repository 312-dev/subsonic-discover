/**
 * Contact sheets of every built-in cover template, drawn with the generated sample art:
 *
 *   docs/covers/<template>.png    six sample playlists at 320 px, and below them at 112 px
 *                                 (about what a phone shows in a list row)
 *   docs/covers/contact-sheet.png every template at 320 px, one row each
 *
 * Usage: npm run covers:preview [-- --out <dir>] [-- --sizes 320,112]
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import { renderTemplate } from '../src/covers/render.ts';
import { samplePlaylist, SAMPLE_PLAYLISTS } from '../src/covers/sample.ts';
import { builtinTemplatesDir, loadTemplate, type Template } from '../src/covers/template.ts';

const { values } = parseArgs({
  options: {
    out: { type: 'string', default: path.join(import.meta.dirname, '..', 'docs', 'covers') },
    sizes: { type: 'string', default: '320,112' },
  },
});
const out = path.resolve(values.out);
const sizes = values.sizes.split(',').map(Number);
const GAP = 16;
const BACKGROUND = '#17181c';

const samples = await Promise.all(SAMPLE_PLAYLISTS.map((sample) => samplePlaylist(sample.key)));

async function row(template: Template, size: number): Promise<Buffer> {
  const tiles = await Promise.all(
    samples.map((sample) => renderTemplate(template, sample.subject, sample.art, size)),
  );
  return sharp({
    create: {
      width: samples.length * (size + GAP) + GAP,
      height: size + GAP,
      channels: 3,
      background: BACKGROUND,
    },
  })
    .composite(tiles.map((input, index) => ({ input, left: GAP + index * (size + GAP), top: GAP })))
    .png()
    .toBuffer();
}

async function stackRows(rows: Buffer[]): Promise<Buffer> {
  const metas = await Promise.all(rows.map((input) => sharp(input).metadata()));
  const width = Math.max(...metas.map((meta) => meta.width ?? 0));
  const height = metas.reduce((sum, meta) => sum + (meta.height ?? 0), 0) + GAP;
  let top = 0;
  const layers = rows.map((input, index) => {
    const layer = { input, left: 0, top };
    top += metas[index]?.height ?? 0;
    return layer;
  });
  return sharp({ create: { width, height, channels: 3, background: BACKGROUND } })
    .composite(layers)
    .png({ compressionLevel: 9, palette: true, quality: 92, dither: 0.6 })
    .toBuffer();
}

mkdirSync(out, { recursive: true });
const root = builtinTemplatesDir();
const ORDER = ['duotone', 'sleeve', 'mosaic'];
const names = readdirSync(root)
  .filter((name) => name !== 'fonts')
  .sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
const overview: Buffer[] = [];
for (const name of names) {
  const template = loadTemplate(path.join(root, name));
  const rows = await Promise.all(sizes.map((size) => row(template, size)));
  overview.push(rows[0] as Buffer);
  const file = path.join(out, `${name}.png`);
  writeFileSync(file, await stackRows(rows));
  process.stdout.write(`wrote ${path.relative(process.cwd(), file)}\n`);
}
const sheet = path.join(out, 'contact-sheet.png');
writeFileSync(sheet, await stackRows(overview));
process.stdout.write(`wrote ${path.relative(process.cwd(), sheet)}\n`);
