/**
 * Colour helpers for cover templates: parsing, mixing, WCAG contrast, a readable ink colour
 * and the clamped "auto" colour taken from album art.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX.test(value);
}

export function parseHex(value: string): Rgb {
  if (!isHexColor(value)) {
    throw new Error(`not a #rgb or #rrggbb colour: ${value}`);
  }
  const hex = value.length === 4 ? [...value.slice(1)].map((c) => c + c).join('') : value.slice(1);
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

export function toHex({ r, g, b }: Rgb): string {
  const part = (value: number) =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

/** `a` moved towards `b` by `amount` (0 keeps `a`, 1 gives `b`). */
export function mix(a: string, b: string, amount: number): string {
  const x = parseHex(a);
  const y = parseHex(b);
  return toHex({
    r: x.r + (y.r - x.r) * amount,
    g: x.g + (y.g - x.g) * amount,
    b: x.b + (y.b - x.b) * amount,
  });
}

/** WCAG relative luminance. */
export function luminance(color: string): number {
  const { r, g, b } = parseHex(color);
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** Whichever of the two inks reads better on `background`. */
export function pickInk(background: string, light: string, dark: string): string {
  return contrast(background, light) >= contrast(background, dark) ? light : dark;
}

/** The default inks: near-white and near-black, faintly tinted with the background colour. */
export function defaultInks(background: string): { light: string; dark: string } {
  return { light: mix(background, '#FFFFFF', 0.95), dark: mix(background, '#000000', 0.92) };
}

export interface Hsl {
  h: number;
  s: number;
  l: number;
}

export function toHsl(color: string): Hsl {
  const { r, g, b } = parseHex(color);
  const [x, y, z] = [r / 255, g / 255, b / 255];
  const max = Math.max(x, y, z);
  const min = Math.min(x, y, z);
  const l = (max + min) / 2;
  if (max === min) {
    return { h: 0, s: 0, l };
  }
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === x) {
    h = (y - z) / d + (y < z ? 6 : 0);
  } else if (max === y) {
    h = (z - x) / d + 2;
  } else {
    h = (x - y) / d + 4;
  }
  return { h: h * 60, s, l };
}

export function fromHsl({ h, s, l }: Hsl): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r, g, b] =
    hp < 1
      ? [c, x, 0]
      : hp < 2
        ? [x, c, 0]
        : hp < 3
          ? [0, c, x]
          : hp < 4
            ? [0, x, c]
            : hp < 5
              ? [x, 0, c]
              : [c, 0, x];
  const m = l - c / 2;
  return toHex({ r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 });
}

const clamp = (value: number, [low, high]: [number, number]) =>
  Math.min(high, Math.max(low, value));

/**
 * A colour from album art made usable as a background: saturation and lightness are pulled
 * into the given ranges so a near-white or near-black cover still gives a real colour.
 */
export function clampColor(
  color: string,
  saturation: [number, number],
  lightness: [number, number],
): string {
  const hsl = toHsl(color);
  return fromHsl({ h: hsl.h, s: clamp(hsl.s, saturation), l: clamp(hsl.l, lightness) });
}

/** A brighter, more saturated version of a colour, for thin accents such as an underline. */
export function accentOf(color: string): string {
  const hsl = toHsl(color);
  return fromHsl({
    h: hsl.h,
    s: Math.min(1, hsl.s * 1.4 + 0.1),
    l: Math.min(0.68, Math.max(0.5, hsl.l * 1.45)),
  });
}
