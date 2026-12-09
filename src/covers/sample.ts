/**
 * Sample playlists with abstract, generated art, for `cover --sample`, the contact sheets in
 * docs/covers and tests. The art is drawn from a seeded generator (shapes, stripes and
 * gradients), so it is the same on every run and contains no real album covers.
 */
import sharp from 'sharp';

import type { CoverSubject } from './render.ts';

/** Mulberry32: a small seeded generator, so samples are reproducible. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HUES: Record<string, number[]> = {
  'discover-weekly': [30, 210, 0, 45],
  'discover-rock': [8, 48, 350, 20],
  'discover-folk': [95, 40, 160, 70],
  'discover-hip-hop': [255, 280, 200, 320],
  'discover-r-b-and-soul': [330, 300, 20, 350],
  'weekly-exploration': [175, 190, 140, 220],
};

/** One square of abstract art, `pixels` wide, as PNG bytes. */
export async function sampleArt(seed: number, pixels = 600, hue = 200): Promise<Buffer> {
  const next = random(seed);
  const pick = (low: number, high: number) => low + (high - low) * next();
  const style = seed % 4;
  const color = (h: number, s: number, l: number) =>
    `hsl(${Math.round(h) % 360}, ${Math.round(s)}%, ${Math.round(l)}%)`;
  const shapes: string[] = [];
  // Background: a two-stop gradient, sometimes dark, sometimes light, so templates are seen
  // on both (the dark case is the one contrast stretching is for).
  const dark = next() < 0.5;
  const base = dark ? pick(8, 22) : pick(62, 85);
  shapes.push(
    `<defs><linearGradient id="g" x1="0" y1="0" x2="${pick(0, 1).toFixed(2)}" y2="1">` +
      `<stop offset="0" stop-color="${color(hue, pick(30, 70), base)}"/>` +
      `<stop offset="1" stop-color="${color(hue + pick(-40, 40), pick(30, 80), base + pick(-10, 12))}"/>` +
      '</linearGradient></defs><rect width="600" height="600" fill="url(#g)"/>',
  );
  if (style === 0) {
    for (let index = 0; index < 7; index += 1) {
      shapes.push(
        `<circle cx="${pick(0, 600)}" cy="${pick(0, 600)}" r="${pick(40, 220)}" fill="${color(hue + pick(-60, 60), pick(40, 90), pick(30, 75))}" opacity="${pick(0.35, 0.9).toFixed(2)}"/>`,
      );
    }
  } else if (style === 1) {
    const angle = pick(-35, 35);
    for (let y = -300; y < 900; y += pick(24, 70)) {
      shapes.push(
        `<rect x="-300" y="${y}" width="1200" height="${pick(8, 40)}" fill="${color(hue + pick(-30, 30), pick(40, 85), pick(20, 80))}" transform="rotate(${angle} 300 300)" opacity="0.85"/>`,
      );
    }
  } else if (style === 2) {
    for (let index = 0; index < 5; index += 1) {
      const x = pick(0, 450);
      const y = pick(0, 450);
      shapes.push(
        `<rect x="${x}" y="${y}" width="${pick(80, 300)}" height="${pick(80, 300)}" fill="${color(hue + pick(-50, 50), pick(40, 90), pick(25, 80))}" transform="rotate(${pick(-20, 20)} ${x} ${y})"/>`,
      );
    }
  } else {
    const cx = pick(200, 400);
    const cy = pick(200, 400);
    for (let r = 300; r > 20; r -= pick(18, 45)) {
      shapes.push(
        `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color(hue + pick(-25, 25), pick(40, 85), pick(20, 85))}" stroke-width="${pick(4, 16)}"/>`,
      );
    }
  }
  // A figure-like silhouette on half the samples, to show whether a subject survives a
  // treatment.
  if (next() < 0.5) {
    const x = pick(180, 420);
    shapes.push(
      `<g fill="${color(hue, 20, dark ? 70 : 12)}"><circle cx="${x}" cy="250" r="52"/>` +
        `<path d="M${x - 95} 600 Q${x - 90} 330 ${x} 320 Q${x + 90} 330 ${x + 95} 600 Z"/></g>`,
    );
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels}" height="${pixels}" viewBox="0 0 600 600">${shapes.join('')}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export interface Sample {
  subject: CoverSubject;
  art: Buffer[];
}

/** The six sample playlists shown in the contact sheets. */
export const SAMPLE_PLAYLISTS: Array<Omit<CoverSubject, 'date' | 'count'>> = [
  {
    key: 'discover-weekly',
    name: 'Discover Weekly',
    eyebrow: 'Discover',
    title: 'Weekly',
    genre: null,
  },
  {
    key: 'discover-rock',
    name: 'Discover: Rock',
    eyebrow: 'Discover',
    title: 'Rock',
    genre: 'Rock',
  },
  {
    key: 'discover-folk',
    name: 'Discover: Folk',
    eyebrow: 'Discover',
    title: 'Folk',
    genre: 'Folk',
  },
  {
    key: 'discover-hip-hop',
    name: 'Discover: Hip Hop',
    eyebrow: 'Discover',
    title: 'Hip Hop',
    genre: 'Hip Hop',
  },
  {
    key: 'discover-r-b-and-soul',
    name: 'Discover: R&B and Soul',
    eyebrow: 'Discover',
    title: 'R&B and Soul',
    genre: 'R&B and Soul',
  },
  {
    key: 'weekly-exploration',
    name: 'Weekly Exploration',
    eyebrow: 'ListenBrainz',
    title: 'Exploration',
    genre: null,
  },
];

/** A sample playlist with four pieces of art, built on a fixed date. */
export async function samplePlaylist(key: string, pixels = 600): Promise<Sample> {
  const index = SAMPLE_PLAYLISTS.findIndex((sample) => sample.key === key);
  if (index === -1) {
    throw new Error(
      `no sample playlist "${key}" (samples: ${SAMPLE_PLAYLISTS.map((sample) => sample.key).join(', ')})`,
    );
  }
  const base = SAMPLE_PLAYLISTS[index] as Omit<CoverSubject, 'date' | 'count'>;
  const hues = HUES[key] ?? [200, 20, 120, 300];
  const art = await Promise.all(
    hues.map((hue, slot) => sampleArt(index * 10 + slot + 1, pixels, hue)),
  );
  return { subject: { ...base, count: 30, date: new Date(2026, 11, 7, 12) }, art };
}
