/**
 * Renders a playlist cover from a template: picks the variant for the requested size, works
 * out the colours, treats and embeds the art, fills the SVG and rasterises it with sharp
 * (librsvg).
 */
import sharp from 'sharp';

import { dataUri, dominantColor, treatArt, type ColorScope } from './art.ts';
import { accentOf, defaultInks, mix, pickInk } from './color.ts';
import { fillSvg, type TextValues } from './svg.ts';
import { mergeRules, type Template, type Variant } from './template.ts';

/** What a cover is about. */
export interface CoverSubject {
  /** Playlist id without the `pl-` prefix, e.g. `discover-rock`. */
  key: string;
  name: string;
  eyebrow: string;
  title: string;
  genre: string | null;
  count: number;
  /** When the playlists were built. */
  date: Date;
  /** A colour that overrides the template's palette (from the config file). */
  color?: string;
}

/** Colour used when the palette says `auto` and there is no art to sample. */
const FALLBACK_COLOR = '#5B6170';
const MAX_ART_PIXELS = 1500;

export function variantFor(template: Template, pixels: number): Variant {
  return (
    template.variants.find((variant) => pixels <= variant.maxSize) ??
    (template.variants[template.variants.length - 1] as Variant)
  );
}

/** ISO 8601 week number. */
export function isoWeek(date: Date): number {
  const day = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  return Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
}

/** Placeholder text values; dates are in the server's local time zone (`TZ`). */
export function textValues(subject: CoverSubject): TextValues {
  return {
    month: subject.date.toLocaleDateString('en-US', { month: 'short' }),
    day: String(subject.date.getDate()),
    title: subject.title,
    eyebrow: subject.eyebrow,
    name: subject.name,
    genre: subject.genre ?? '',
    count: String(subject.count),
    date: subject.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    week: String(isoWeek(subject.date)),
    year: String(subject.date.getFullYear()),
  };
}

/** The base colour: config override, then the template's playlist, genre and default entries. */
export async function baseColor(
  template: Template,
  subject: CoverSubject,
  lead: Buffer | undefined,
): Promise<string> {
  const { palette } = template;
  const named = (value: string) => palette.colors[value] ?? value;
  if (subject.color) {
    return subject.color;
  }
  const forPlaylist = palette.playlists[subject.key];
  if (forPlaylist) {
    return named(forPlaylist);
  }
  if (subject.genre) {
    const wanted = subject.genre.toLowerCase();
    const match = Object.entries(palette.genres).find(([genre]) => genre.toLowerCase() === wanted);
    if (match) {
      return named(match[1]);
    }
  }
  if (palette.default !== 'auto') {
    return named(palette.default);
  }
  // A playlist the palette does not name (a user's own, or a user-defined genre) keeps one
  // colour from week to week: a palette colour chosen by its id, not by this week's art.
  if (subject.key !== '' && Object.keys(palette.genres).length > 0) {
    const colours = Object.values(palette.genres);
    let hash = 2166136261;
    for (const char of subject.key) {
      hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    }
    return named(colours[hash % colours.length] as string);
  }
  if (!lead) {
    return FALLBACK_COLOR;
  }
  try {
    return await dominantColor(lead, palette.auto.saturation, palette.auto.lightness);
  } catch {
    return FALLBACK_COLOR;
  }
}

export async function colorScope(
  template: Template,
  subject: CoverSubject,
  lead: Buffer | undefined,
): Promise<ColorScope> {
  const color = await baseColor(template, subject, lead);
  const inks = template.palette.ink ?? defaultInks(color);
  return {
    color,
    ink: pickInk(color, inks.light, inks.dark),
    accent: accentOf(color),
    named: template.palette.colors,
  };
}

/**
 * The cover as JPEG bytes, `pixels` square. `art` holds raw image bytes for the playlist's
 * first distinct album covers (any number, possibly none); missing art is filled with a flat
 * tile in a darker shade of the playlist colour.
 */
export async function renderTemplate(
  template: Template,
  subject: CoverSubject,
  art: Buffer[],
  pixels: number,
): Promise<Buffer> {
  const variant = variantFor(template, pixels);
  const scope = await colorScope(template, subject, art[0]);
  const artPixels = Math.min(
    MAX_ART_PIXELS,
    Math.max(16, Math.ceil((template.art.size * pixels) / template.size)),
  );
  const placeholder = await sharp({
    create: {
      width: 16,
      height: 16,
      channels: 3,
      background: mix(scope.color, '#000000', 0.35),
    },
  })
    .png()
    .toBuffer();
  const uris = await Promise.all(
    Array.from({ length: template.art.count }, async (_, index) => {
      const source = art.length > 0 ? (art[index % art.length] as Buffer) : placeholder;
      let treated: Buffer;
      try {
        treated = await treatArt(source, artPixels, template.art.treatments, scope);
      } catch {
        treated = await treatArt(placeholder, artPixels, template.art.treatments, scope);
      }
      const jpeg = await sharp(treated).jpeg({ quality: 90 }).toBuffer();
      return dataUri(jpeg, 'image/jpeg');
    }),
  );
  const svg = fillSvg(
    variant.source,
    {
      text: textValues(subject),
      colors: { color: scope.color, ink: scope.ink, accent: scope.accent },
      art: uris,
    },
    mergeRules(template.text, variant.text),
    template.fonts,
    pixels,
  );
  return sharp(Buffer.from(svg))
    .resize(pixels, pixels)
    .flatten({ background: scope.color })
    .jpeg({ quality: 88 })
    .toBuffer();
}
