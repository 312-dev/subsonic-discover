/**
 * Photo treatments for cover art, done in sharp before the art is embedded in the SVG, and the
 * dominant colour of the lead art for `"palette": { "default": "auto" }`.
 *
 * librsvg can blend and filter too, but treating the pixels here keeps the template SVG small,
 * gives the same result for embedded art at every output size, and lets `normalize` stretch
 * contrast from the image's own histogram, which an SVG filter cannot measure.
 */
import sharp from 'sharp';

import { clampColor, mix, parseHex, toHex } from './color.ts';
import type { Treatment } from './template.ts';

export interface ColorScope {
  color: string;
  ink: string;
  accent: string;
  named: Record<string, string>;
}

/** Resolves a manifest colour expression (`#hex`, a name, `{{color}}`, `mix(a, b, t)`). */
export function resolveColor(expression: string, scope: ColorScope): string {
  const value = expression.trim();
  const mixed = /^mix\((.+),(.+),\s*([0-9.]+)\s*\)$/.exec(value);
  if (mixed) {
    return mix(
      resolveColor(mixed[1] as string, scope),
      resolveColor(mixed[2] as string, scope),
      Number(mixed[3]),
    );
  }
  const placeholder = /^\{\{\s*(color|ink|accent)\s*\}\}$/.exec(value)?.[1];
  if (placeholder) {
    return scope[placeholder as 'color' | 'ink' | 'accent'];
  }
  return scope.named[value] ?? value;
}

async function solid(width: number, height: number, color: string, opacity: number) {
  const { r, g, b } = parseHex(color);
  return sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: opacity } },
  })
    .png()
    .toBuffer();
}

/** Square-crops `image` to `pixels` and applies the treatments in order. */
export async function treatArt(
  image: Buffer,
  pixels: number,
  treatments: Treatment[],
  scope: ColorScope,
): Promise<Buffer> {
  let current: Buffer = await sharp(image)
    .rotate()
    .resize(pixels, pixels, { fit: 'cover' })
    .removeAlpha()
    .toColourspace('srgb')
    .png()
    .toBuffer();
  for (const treatment of treatments) {
    let step = sharp(current);
    switch (treatment.type) {
      case 'grayscale':
        step = step.grayscale().toColourspace('srgb');
        break;
      case 'normalize':
        step = step.normalise({ lower: treatment.lower, upper: treatment.upper });
        break;
      case 'exposure': {
        current = await expose(current, treatment.target);
        continue;
      }
      case 'blur':
        step = step.blur(treatment.sigma * (pixels / 600));
        break;
      case 'saturate':
        step = step.modulate({ saturation: treatment.amount });
        break;
      case 'tint': {
        const color = resolveColor(treatment.color, scope);
        step = step.composite([
          { input: await solid(pixels, pixels, color, treatment.opacity), blend: treatment.blend },
        ]);
        break;
      }
      case 'duotone': {
        const shadow = parseHex(resolveColor(treatment.shadow, scope));
        const highlight = parseHex(resolveColor(treatment.highlight, scope));
        const gray = await sharp(current).grayscale().toColourspace('srgb').png().toBuffer();
        step = sharp(gray)
          .ensureAlpha()
          .removeAlpha()
          .linear(
            [
              (highlight.r - shadow.r) / 255,
              (highlight.g - shadow.g) / 255,
              (highlight.b - shadow.b) / 255,
            ],
            [shadow.r, shadow.g, shadow.b],
          );
        break;
      }
    }
    current = await step.removeAlpha().png().toBuffer();
  }
  return current;
}

/**
 * Moves the mid-tones with a gamma curve so the mean brightness lands on `target` (0 to 1).
 * Black and white points stay put, so a dark cover gains visible detail without going grey.
 * The exponent is limited to 0.4 to 2.5 so near-black or near-white art is not wrecked.
 */
async function expose(image: Buffer, target: number): Promise<Buffer> {
  const stats = await sharp(image).stats();
  const means = stats.channels.slice(0, 3).map((channel) => channel.mean / 255);
  const mean = Math.min(
    0.995,
    Math.max(0.005, means.reduce((sum, value) => sum + value, 0) / means.length),
  );
  const exponent = Math.min(2.5, Math.max(0.4, Math.log(target) / Math.log(mean)));
  const lut = new Uint8Array(256);
  for (let value = 0; value < 256; value += 1) {
    lut[value] = Math.round(255 * (value / 255) ** exponent);
  }
  const { data, info } = await sharp(image)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (let index = 0; index < data.length; index += 1) {
    data[index] = lut[data[index] as number] as number;
  }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .png()
    .toBuffer();
}

/**
 * The most common colour of the art (sharp's 4096-bin histogram), pulled into the readable
 * saturation and lightness ranges.
 */
export async function dominantColor(
  image: Buffer,
  saturation: [number, number],
  lightness: [number, number],
): Promise<string> {
  const { dominant } = await sharp(image).resize(64, 64, { fit: 'cover' }).removeAlpha().stats();
  return clampColor(toHex(dominant), saturation, lightness);
}

export function dataUri(png: Buffer, type = 'image/png'): string {
  return `data:${type};base64,${png.toString('base64')}`;
}
