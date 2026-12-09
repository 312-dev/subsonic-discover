/**
 * The preview badge on track, album, artist and plain-mosaic playlist covers: a white tab
 * flush to one corner of the cover, with only the corner that points into the cover rounded,
 * holding a near-black play triangle and the preview length ("30s").
 *
 * The measurements are those of the approved design on a 200 px cover and scale with the
 * cover: tab height 33, padding 11 left and 14 right, triangle 10 wide and 13 tall, 6 between
 * triangle and text, text 17 px Archivo ExtraBold tracked -0.04 em, corner radius 16. The text is drawn as
 * vector outlines with opentype.js, like the cover templates, so no system font is needed.
 * The SVG is laid out in output pixels for the exact cover size, so it is sharp at any size.
 */
import path from 'node:path';

import type { Font } from 'opentype.js';

import type { BadgePosition } from '../config.ts';
import { builtinFontsDir } from './template.ts';
import { capHeight, loadFont, pathData } from './text.ts';

/**
 * Changes whenever the badge looks different, so the versioned `coverArt` ids change and
 * clients fetch the new covers.
 */
export const BADGE_VERSION = 2;

/** The design's measurements, on a 200 px cover. */
const DESIGN = {
  cover: 200,
  height: 33,
  padLeft: 11,
  padRight: 14,
  triangleWidth: 10,
  triangleHeight: 13,
  gap: 6,
  fontSize: 17,
  radius: 16,
  /** Archivo ExtraBold is wider than the design's system font; tighter tracking evens it out. */
  letterSpacing: -0.04,
};
const TAB = '#FFFFFF';
const INK = '#111111';

let font: Font | null = null;
function badgeFont(): Font {
  font ??= loadFont(path.join(builtinFontsDir(), 'Archivo-ExtraBold.ttf'));
  return font;
}

export interface Badge {
  /** A complete SVG document, `width` by `height` pixels. */
  svg: string;
  width: number;
  height: number;
  /** Where the badge goes on the cover. */
  left: number;
  top: number;
}

const fixed = (value: number) => Number(value.toFixed(2));

/** The badge for a `size` pixel cover, in the given corner, reading `<seconds>s`. */
export function badgeFor(size: number, position: BadgePosition, seconds: number): Badge {
  const scale = size / DESIGN.cover;
  const text = `${seconds}s`;
  const face = badgeFont();
  const fontSize = DESIGN.fontSize * scale;
  // The letters' ink, not their advance, so the padding matches the design on both sides.
  const tracking = { kerning: true, letterSpacing: DESIGN.letterSpacing };
  const outline = face.getPath(text, 0, 0, fontSize, tracking).commands;
  const xs = outline.flatMap((command) => ('x' in command ? [command.x] : []));
  const inkLeft = Math.min(...xs);
  const textWidth = Math.max(...xs) - inkLeft;
  const height = Math.round(DESIGN.height * scale);
  const width = Math.round(
    (DESIGN.padLeft + DESIGN.triangleWidth + DESIGN.gap + DESIGN.padRight) * scale + textWidth,
  );
  const radius = Math.min(DESIGN.radius * scale, height);
  const [vertical, horizontal] = position.split('-') as ['top' | 'bottom', 'left' | 'right'];

  // The rounded corner is the one diagonally opposite the cover corner the tab sits in.
  const roundTop = vertical === 'bottom';
  const roundRight = horizontal === 'left';
  const corner = (round: boolean) => (round ? radius : 0);
  const tl = corner(roundTop && !roundRight);
  const tr = corner(roundTop && roundRight);
  const br = corner(!roundTop && roundRight);
  const bl = corner(!roundTop && !roundRight);
  const tab = [
    `M${fixed(tl)} 0`,
    `H${fixed(width - tr)}`,
    tr ? `A${fixed(tr)} ${fixed(tr)} 0 0 1 ${width} ${fixed(tr)}` : '',
    `V${fixed(height - br)}`,
    br ? `A${fixed(br)} ${fixed(br)} 0 0 1 ${fixed(width - br)} ${height}` : '',
    `H${fixed(bl)}`,
    bl ? `A${fixed(bl)} ${fixed(bl)} 0 0 1 0 ${fixed(height - bl)}` : '',
    `V${fixed(tl)}`,
    tl ? `A${fixed(tl)} ${fixed(tl)} 0 0 1 ${fixed(tl)} 0` : '',
    'Z',
  ].join('');

  const middle = height / 2;
  const triangleLeft = DESIGN.padLeft * scale;
  const triangleWidth = DESIGN.triangleWidth * scale;
  const triangleHalf = (DESIGN.triangleHeight * scale) / 2;
  const triangle =
    `M${fixed(triangleLeft)} ${fixed(middle - triangleHalf)}` +
    `L${fixed(triangleLeft + triangleWidth)} ${fixed(middle)}` +
    `L${fixed(triangleLeft)} ${fixed(middle + triangleHalf)}Z`;
  // Capitals and figures centred on the tab's middle.
  const baseline = middle + (capHeight(face) * fontSize) / 2;
  const textLeft = triangleLeft + triangleWidth + DESIGN.gap * scale;
  const letters = pathData(
    face.getPath(text, textLeft - inkLeft, baseline, fontSize, tracking).commands,
  );

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}">` +
    `<path d="${tab}" fill="${TAB}"/>` +
    `<path d="${triangle}" fill="${INK}"/>` +
    `<path d="${letters}" fill="${INK}"/>` +
    `</svg>`;
  return {
    svg,
    width,
    height,
    left: horizontal === 'left' ? 0 : size - width,
    top: vertical === 'top' ? 0 : size - height,
  };
}
