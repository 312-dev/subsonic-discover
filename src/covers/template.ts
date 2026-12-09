/**
 * Cover templates: a folder with `template.json` (the manifest), `template.svg` and optionally
 * size variants, fonts and images. This module reads and checks a template; `svg.ts` fills
 * one in and `render.ts` rasterises it.
 *
 * Every problem is a `TemplateError` naming the file and key, so a broken user template is
 * reported clearly and the caller can fall back to a built-in one.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isHexColor } from './color.ts';
import { DEFAULT_RULE, readTextElement, ruleFromAttributes } from './svg.ts';
import { loadFont, pickFont, type LoadedFont, type TextRule } from './text.ts';

export class TemplateError extends Error {
  override name = 'TemplateError';
  readonly file: string;
  readonly key: string;
  constructor(file: string, key: string, message: string) {
    super(`${file}${key ? ` (${key})` : ''}: ${message}`);
    this.file = file;
    this.key = key;
  }
}

/** Placeholders a template may use. `art.N` are image URIs; the rest are text or colours. */
export const TEXT_PLACEHOLDERS = [
  'month',
  'day',
  'title',
  'eyebrow',
  'name',
  'genre',
  'count',
  'date',
  'week',
  'year',
] as const;
export const COLOR_PLACEHOLDERS = ['color', 'ink', 'accent'] as const;
export const ART_PLACEHOLDERS = ['art.0', 'art.1', 'art.2', 'art.3'] as const;
const KNOWN = new Set<string>([...TEXT_PLACEHOLDERS, ...COLOR_PLACEHOLDERS, ...ART_PLACEHOLDERS]);

export type Treatment =
  | { type: 'grayscale' }
  | { type: 'normalize'; lower: number; upper: number }
  | { type: 'exposure'; target: number }
  | { type: 'blur'; sigma: number }
  | { type: 'saturate'; amount: number }
  | {
      type: 'tint';
      color: string;
      blend: 'multiply' | 'screen' | 'overlay' | 'soft-light';
      opacity: number;
    }
  | { type: 'duotone'; shadow: string; highlight: string };

export interface Variant {
  /** Used for requested sizes up to this many pixels. */
  maxSize: number;
  svg: string;
  text: Record<string, Partial<TextRule>>;
  /** The checked SVG source, read when the template loads. */
  source: string;
}

export interface Palette {
  default: string;
  auto: { saturation: [number, number]; lightness: [number, number] };
  colors: Record<string, string>;
  genres: Record<string, string>;
  playlists: Record<string, string>;
  ink: { light: string; dark: string } | null;
}

export interface Template {
  /** Short name (the folder name). */
  id: string;
  dir: string;
  name: string;
  description: string;
  version: string;
  author: string;
  license: string;
  /** Design size: the SVG viewBox is `0 0 size size`. */
  size: number;
  fonts: LoadedFont[];
  art: { source: 'lead' | 'mosaic'; count: number; size: number; treatments: Treatment[] };
  palette: Palette;
  text: Record<string, TextRule>;
  /** Variants by ascending `maxSize`, then the default SVG (`maxSize` Infinity). */
  variants: Variant[];
  /** Hash of the manifest and every SVG, so an edited template renders anew. */
  hash: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** The templates shipped with the server: `<repo>/templates` from both src/ and dist/. */
export function builtinTemplatesDir(): string {
  for (const candidate of [
    path.join(here, '..', '..', 'templates'),
    path.join(here, '..', 'templates'),
  ]) {
    if (existsSync(path.join(candidate, 'duotone', 'template.json'))) {
      return candidate;
    }
  }
  throw new Error('the built-in templates folder was not found');
}

/** `@fonts/<file>` in a manifest names a font shipped in the built-in `templates/fonts`. */
export function builtinFontsDir(): string {
  return path.join(builtinTemplatesDir(), 'fonts');
}

type Json = Record<string, unknown>;

function expectKeys(file: string, where: string, value: Json, allowed: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TemplateError(
        file,
        where ? `${where}.${key}` : key,
        `unknown key (known: ${allowed.join(', ')})`,
      );
    }
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(file: string, key: string, value: unknown, fallback?: string): string {
  if (value === undefined && fallback !== undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TemplateError(file, key, 'must be a non-empty string');
  }
  return value;
}

function num(
  file: string,
  key: string,
  value: unknown,
  min: number,
  max: number,
  fallback?: number,
): number {
  if (value === undefined && fallback !== undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TemplateError(file, key, `must be a number from ${min} to ${max}`);
  }
  return value;
}

function range(
  file: string,
  key: string,
  value: unknown,
  fallback: [number, number],
): [number, number] {
  if (value === undefined) {
    return fallback;
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !value.every((entry) => typeof entry === 'number' && entry >= 0 && entry <= 1) ||
    (value[0] as number) > (value[1] as number)
  ) {
    throw new TemplateError(file, key, 'must be [low, high] with 0 <= low <= high <= 1');
  }
  return value as [number, number];
}

/** Resolves a path inside the template folder; anything that escapes it is refused. */
export function insideTemplate(dir: string, file: string, relative: string, key: string): string {
  if (relative.startsWith('@fonts/')) {
    return path.join(builtinFontsDir(), path.basename(relative.slice('@fonts/'.length)));
  }
  if (path.isAbsolute(relative) || /^[a-z][a-z0-9+.-]*:/i.test(relative)) {
    throw new TemplateError(file, key, 'must be a path inside the template folder');
  }
  const root = realpathSync(dir);
  const resolved = path.resolve(root, relative);
  const real = existsSync(resolved) ? realpathSync(resolved) : resolved;
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new TemplateError(file, key, 'must be a path inside the template folder');
  }
  if (!existsSync(real)) {
    throw new TemplateError(file, key, `file not found: ${relative}`);
  }
  return real;
}

/**
 * A colour as a manifest may write it: `#hex`, a palette colour name, `{{color}}`, `{{ink}}`,
 * `{{accent}}`, or `mix(a, b, amount)` of two of those.
 */
export function checkColorExpression(
  file: string,
  key: string,
  value: unknown,
  named: Record<string, string>,
): string {
  if (typeof value !== 'string') {
    throw new TemplateError(file, key, 'must be a colour');
  }
  const expression = value.trim();
  const mixed = /^mix\((.+),(.+),\s*([0-9.]+)\s*\)$/.exec(expression);
  if (mixed) {
    checkColorExpression(file, key, mixed[1], named);
    checkColorExpression(file, key, mixed[2], named);
    num(file, key, Number(mixed[3]), 0, 1);
    return expression;
  }
  if (
    isHexColor(expression) ||
    expression in named ||
    /^\{\{\s*(color|ink|accent)\s*\}\}$/.test(expression)
  ) {
    return expression;
  }
  throw new TemplateError(
    file,
    key,
    `"${expression}" is not a colour (use #rrggbb, a palette colour, {{color}}, {{ink}}, {{accent}} or mix(a, b, 0.5))`,
  );
}

const TREATMENTS = ['grayscale', 'normalize', 'exposure', 'blur', 'saturate', 'tint', 'duotone'];

function parseTreatment(
  file: string,
  key: string,
  value: unknown,
  named: Record<string, string>,
): Treatment {
  if (!isObject(value) || typeof value.type !== 'string' || !TREATMENTS.includes(value.type)) {
    throw new TemplateError(file, `${key}.type`, `must be one of ${TREATMENTS.join(', ')}`);
  }
  switch (value.type) {
    case 'grayscale':
      expectKeys(file, key, value, ['type']);
      return { type: 'grayscale' };
    case 'normalize':
      expectKeys(file, key, value, ['type', 'lower', 'upper']);
      return {
        type: 'normalize',
        lower: num(file, `${key}.lower`, value.lower, 0, 99, 1),
        upper: num(file, `${key}.upper`, value.upper, 1, 100, 99),
      };
    case 'exposure':
      expectKeys(file, key, value, ['type', 'target']);
      return {
        type: 'exposure',
        target: num(file, `${key}.target`, value.target, 0.05, 0.95, 0.45),
      };
    case 'blur':
      expectKeys(file, key, value, ['type', 'sigma']);
      return { type: 'blur', sigma: num(file, `${key}.sigma`, value.sigma, 0.3, 100) };
    case 'saturate':
      expectKeys(file, key, value, ['type', 'amount']);
      return { type: 'saturate', amount: num(file, `${key}.amount`, value.amount, 0, 4) };
    case 'tint': {
      expectKeys(file, key, value, ['type', 'color', 'blend', 'opacity']);
      const blend = value.blend ?? 'multiply';
      if (!['multiply', 'screen', 'overlay', 'soft-light'].includes(blend as string)) {
        throw new TemplateError(
          file,
          `${key}.blend`,
          'must be multiply, screen, overlay or soft-light',
        );
      }
      return {
        type: 'tint',
        color: checkColorExpression(file, `${key}.color`, value.color, named),
        blend: blend as 'multiply',
        opacity: num(file, `${key}.opacity`, value.opacity, 0, 1, 1),
      };
    }
    default:
      expectKeys(file, key, value, ['type', 'shadow', 'highlight']);
      return {
        type: 'duotone',
        shadow: checkColorExpression(file, `${key}.shadow`, value.shadow, named),
        highlight: checkColorExpression(file, `${key}.highlight`, value.highlight, named),
      };
  }
}

const RULE_KEYS = [
  'font',
  'weight',
  'style',
  'size',
  'maxSize',
  'minSize',
  'maxLines',
  'width',
  'lineHeight',
  'letterSpacing',
  'transform',
  'anchor',
  'above',
  'gap',
];

function parseRule(
  file: string,
  key: string,
  value: unknown,
  fonts: LoadedFont[],
  partial: boolean,
): Partial<TextRule> {
  if (!isObject(value)) {
    throw new TemplateError(file, key, 'must be an object');
  }
  expectKeys(file, key, value, RULE_KEYS);
  const rule: Partial<TextRule> = {};
  if (value.font !== undefined || !partial) {
    rule.font = str(file, `${key}.font`, value.font);
  }
  if (value.weight !== undefined || !partial) {
    rule.weight = num(file, `${key}.weight`, value.weight, 1, 1000, 400);
  }
  if (value.style !== undefined || !partial) {
    const style = value.style ?? 'normal';
    if (style !== 'normal' && style !== 'italic') {
      throw new TemplateError(file, `${key}.style`, 'must be normal or italic');
    }
    rule.style = style;
  }
  for (const name of ['size', 'maxSize', 'minSize', 'width'] as const) {
    if (value[name] !== undefined) {
      rule[name] = num(file, `${key}.${name}`, value[name], 1, 10_000);
    }
  }
  if (value.maxLines !== undefined || !partial) {
    rule.maxLines = num(file, `${key}.maxLines`, value.maxLines, 1, 10, 1);
  }
  if (value.lineHeight !== undefined || !partial) {
    rule.lineHeight = num(file, `${key}.lineHeight`, value.lineHeight, 0.5, 3, 1.1);
  }
  if (value.letterSpacing !== undefined || !partial) {
    rule.letterSpacing = num(file, `${key}.letterSpacing`, value.letterSpacing, -0.5, 1, 0);
  }
  if (value.transform !== undefined || !partial) {
    const transform = value.transform ?? 'none';
    if (!['none', 'uppercase', 'lowercase'].includes(transform as string)) {
      throw new TemplateError(file, `${key}.transform`, 'must be none, uppercase or lowercase');
    }
    rule.transform = transform as TextRule['transform'];
  }
  if (value.anchor !== undefined || !partial) {
    const anchor = value.anchor ?? 'first-baseline';
    if (anchor !== 'first-baseline' && anchor !== 'last-baseline') {
      throw new TemplateError(file, `${key}.anchor`, 'must be first-baseline or last-baseline');
    }
    rule.anchor = anchor;
  }
  if (value.above !== undefined) {
    rule.above = str(file, `${key}.above`, value.above);
  }
  if (value.gap !== undefined) {
    rule.gap = num(file, `${key}.gap`, value.gap, -1000, 1000);
  }
  if (!partial && rule.size === undefined && rule.maxSize === undefined) {
    throw new TemplateError(file, key, 'needs "size", or "maxSize" and "minSize" to fit the text');
  }
  if (rule.maxSize !== undefined && rule.minSize !== undefined && rule.minSize > rule.maxSize) {
    throw new TemplateError(file, `${key}.minSize`, 'must not be larger than maxSize');
  }
  if (rule.font !== undefined && !pickFont(fonts, rule.font, rule.weight, rule.style)) {
    throw new TemplateError(
      file,
      `${key}.font`,
      `"${rule.font}" is not one of the template's fonts`,
    );
  }
  return rule;
}

const MAX_SVG_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

/**
 * Reads a template SVG and makes it safe to render: no DTDs or entities, scripts,
 * `foreignObject`, event handlers or style sheets; `href`s only to fragments, `data:` images,
 * `{{art.N}}` or image files inside the template folder (which are inlined); `url()` only to
 * fragments. Placeholders must be known names.
 */
export function readTemplateSvg(dir: string, relative: string, size: number): string {
  const file = path.join(path.basename(dir), relative);
  const full = insideTemplate(dir, file, relative, 'svg');
  if (statSync(full).size > MAX_SVG_BYTES) {
    throw new TemplateError(file, '', 'is larger than 2 MB');
  }
  let svg = readFileSync(full, 'utf8');
  for (const [pattern, what] of [
    [/<!DOCTYPE/i, 'a DOCTYPE'],
    [/<!ENTITY/i, 'an entity declaration'],
    [/<script\b/i, 'a <script> element'],
    [/<foreignObject\b/i, 'a <foreignObject> element'],
    [/<\?xml-stylesheet/i, 'a style sheet reference'],
    [/\son[a-z]+\s*=/i, 'an event handler attribute'],
    [/@import/i, 'an @import'],
  ] as const) {
    if (pattern.test(svg)) {
      throw new TemplateError(file, '', `contains ${what}, which templates may not use`);
    }
  }
  svg = svg.replace(
    /((?:xlink:)?href)\s*=\s*(["'])(.*?)\2/gi,
    (match, attribute: string, quote: string, value: string) => {
      const target = value.trim();
      if (target.startsWith('#') || /^data:image\/(png|jpeg|webp|gif);base64,/i.test(target)) {
        return match;
      }
      if (/^\{\{\s*art\.[0-3]\s*\}\}$/.test(target)) {
        return match;
      }
      if (
        /^[a-z][a-z0-9+.-]*:/i.test(target) ||
        target.startsWith('/') ||
        target.startsWith('\\')
      ) {
        throw new TemplateError(
          file,
          attribute,
          `"${target}" is not allowed: templates cannot load remote or absolute references`,
        );
      }
      const type = IMAGE_TYPES[path.extname(target).toLowerCase()];
      if (!type) {
        throw new TemplateError(
          file,
          attribute,
          `"${target}" is not allowed: use a #fragment, {{art.N}} or a PNG, JPEG or WebP file in the template folder`,
        );
      }
      const image = insideTemplate(dir, file, target, attribute);
      const data = readFileSync(image).toString('base64');
      return `${attribute}=${quote}data:${type};base64,${data}${quote}`;
    },
  );
  for (const match of svg.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) {
    if (!(match[2] ?? '').startsWith('#')) {
      throw new TemplateError(
        file,
        'url()',
        `"${match[2]}" is not allowed: only url(#id) may be used`,
      );
    }
  }
  for (const match of svg.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    if (!KNOWN.has(match[1] ?? '')) {
      throw new TemplateError(
        file,
        `{{${match[1]}}}`,
        `unknown placeholder (known: ${[...KNOWN].join(', ')})`,
      );
    }
  }
  const viewBox = /<svg\b[^>]*\bviewBox\s*=\s*["']([^"']*)["']/i.exec(svg)?.[1];
  const parts = viewBox
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    !parts ||
    parts.length !== 4 ||
    parts[0] !== 0 ||
    parts[1] !== 0 ||
    parts[2] !== size ||
    parts[3] !== size
  ) {
    throw new TemplateError(
      file,
      'viewBox',
      `the root <svg> needs viewBox="0 0 ${size} ${size}" (the manifest's size)`,
    );
  }
  return svg;
}

const MANIFEST_KEYS = [
  'name',
  'description',
  'version',
  'author',
  'license',
  'size',
  'fonts',
  'art',
  'palette',
  'text',
  'variants',
];

/** Loads and checks the template in `dir`. Throws `TemplateError`. */
export function loadTemplate(dir: string): Template {
  const id = path.basename(dir);
  const file = path.join(id, 'template.json');
  const manifestPath = path.join(dir, 'template.json');
  if (!existsSync(manifestPath)) {
    throw new TemplateError(file, '', 'not found');
  }
  const raw = readFileSync(manifestPath, 'utf8');
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new TemplateError(file, '', `is not valid JSON: ${(error as Error).message}`);
  }
  if (!isObject(manifest)) {
    throw new TemplateError(file, '', 'must be a JSON object');
  }
  expectKeys(file, '', manifest, MANIFEST_KEYS);
  const size = num(file, 'size', manifest.size, 16, 4000, 600);

  if (!Array.isArray(manifest.fonts)) {
    throw new TemplateError(file, 'fonts', 'must be a list of font files');
  }
  const fonts: LoadedFont[] = manifest.fonts.map((entry, index) => {
    const key = `fonts[${index}]`;
    if (!isObject(entry)) {
      throw new TemplateError(file, key, 'must be an object');
    }
    expectKeys(file, key, entry, ['family', 'file', 'weight', 'style']);
    const fontFile = insideTemplate(dir, file, str(file, `${key}.file`, entry.file), `${key}.file`);
    const style = entry.style ?? 'normal';
    if (style !== 'normal' && style !== 'italic') {
      throw new TemplateError(file, `${key}.style`, 'must be normal or italic');
    }
    try {
      return {
        family: str(file, `${key}.family`, entry.family),
        weight: num(file, `${key}.weight`, entry.weight, 1, 1000, 400),
        style,
        file: fontFile,
        font: loadFont(fontFile),
      };
    } catch (error) {
      if (error instanceof TemplateError) {
        throw error;
      }
      throw new TemplateError(
        file,
        `${key}.file`,
        `could not be read as a font: ${(error as Error).message}`,
      );
    }
  });

  const paletteRaw = manifest.palette ?? {};
  if (!isObject(paletteRaw)) {
    throw new TemplateError(file, 'palette', 'must be an object');
  }
  expectKeys(file, 'palette', paletteRaw, [
    'default',
    'auto',
    'colors',
    'genres',
    'playlists',
    'ink',
  ]);
  const colors: Record<string, string> = {};
  if (paletteRaw.colors !== undefined) {
    if (!isObject(paletteRaw.colors)) {
      throw new TemplateError(file, 'palette.colors', 'must map names to #rrggbb colours');
    }
    for (const [name, value] of Object.entries(paletteRaw.colors)) {
      if (!isHexColor(value)) {
        throw new TemplateError(file, `palette.colors.${name}`, 'must be a #rgb or #rrggbb colour');
      }
      colors[name] = value;
    }
  }
  const colorMap = (key: 'genres' | 'playlists'): Record<string, string> => {
    const value = paletteRaw[key];
    if (value === undefined) {
      return {};
    }
    if (!isObject(value)) {
      throw new TemplateError(file, `palette.${key}`, 'must map names to colours');
    }
    const out: Record<string, string> = {};
    for (const [name, color] of Object.entries(value)) {
      if (!isHexColor(color) && !(typeof color === 'string' && color in colors)) {
        throw new TemplateError(
          file,
          `palette.${key}.${name}`,
          'must be #rrggbb or a palette colour name',
        );
      }
      out[name] = color as string;
    }
    return out;
  };
  const autoRaw = paletteRaw.auto ?? {};
  if (!isObject(autoRaw)) {
    throw new TemplateError(file, 'palette.auto', 'must be an object');
  }
  expectKeys(file, 'palette.auto', autoRaw, ['saturation', 'lightness']);
  const paletteDefault = paletteRaw.default ?? 'auto';
  if (
    paletteDefault !== 'auto' &&
    !isHexColor(paletteDefault) &&
    !(typeof paletteDefault === 'string' && paletteDefault in colors)
  ) {
    throw new TemplateError(
      file,
      'palette.default',
      'must be "auto", #rrggbb or a palette colour name',
    );
  }
  let ink: Palette['ink'] = null;
  if (paletteRaw.ink !== undefined) {
    if (
      !isObject(paletteRaw.ink) ||
      !isHexColor(paletteRaw.ink.light) ||
      !isHexColor(paletteRaw.ink.dark)
    ) {
      throw new TemplateError(
        file,
        'palette.ink',
        'must be { "light": "#rrggbb", "dark": "#rrggbb" }',
      );
    }
    expectKeys(file, 'palette.ink', paletteRaw.ink, ['light', 'dark']);
    ink = { light: paletteRaw.ink.light, dark: paletteRaw.ink.dark };
  }
  const palette: Palette = {
    default: paletteDefault as string,
    auto: {
      saturation: range(file, 'palette.auto.saturation', autoRaw.saturation, [0.35, 0.7]),
      lightness: range(file, 'palette.auto.lightness', autoRaw.lightness, [0.3, 0.48]),
    },
    colors,
    genres: colorMap('genres'),
    playlists: colorMap('playlists'),
    ink,
  };

  const artRaw = manifest.art ?? { source: 'lead' };
  if (!isObject(artRaw)) {
    throw new TemplateError(file, 'art', 'must be an object');
  }
  expectKeys(file, 'art', artRaw, ['source', 'count', 'size', 'treatments']);
  const source = artRaw.source ?? 'lead';
  if (source !== 'lead' && source !== 'mosaic') {
    throw new TemplateError(file, 'art.source', 'must be lead or mosaic');
  }
  if (artRaw.treatments !== undefined && !Array.isArray(artRaw.treatments)) {
    throw new TemplateError(file, 'art.treatments', 'must be a list');
  }
  const art = {
    source: source as 'lead' | 'mosaic',
    count: source === 'lead' ? 1 : num(file, 'art.count', artRaw.count, 1, 4, 4),
    size: num(file, 'art.size', artRaw.size, 16, 4000, size),
    treatments: ((artRaw.treatments as unknown[] | undefined) ?? []).map((entry, index) =>
      parseTreatment(file, `art.treatments[${index}]`, entry, colors),
    ),
  };

  const textRaw = manifest.text ?? {};
  if (!isObject(textRaw)) {
    throw new TemplateError(file, 'text', 'must map text element ids to fitting rules');
  }
  const text: Record<string, TextRule> = {};
  for (const [name, value] of Object.entries(textRaw)) {
    text[name] = parseRule(file, `text.${name}`, value, fonts, false) as TextRule;
  }

  const variants: Variant[] = [];
  if (manifest.variants !== undefined) {
    if (!Array.isArray(manifest.variants)) {
      throw new TemplateError(file, 'variants', 'must be a list');
    }
    manifest.variants.forEach((entry, index) => {
      const key = `variants[${index}]`;
      if (!isObject(entry)) {
        throw new TemplateError(file, key, 'must be an object');
      }
      expectKeys(file, key, entry, ['maxSize', 'svg', 'text']);
      const overrides: Record<string, Partial<TextRule>> = {};
      if (entry.text !== undefined) {
        if (!isObject(entry.text)) {
          throw new TemplateError(file, `${key}.text`, 'must map text element ids to rules');
        }
        for (const [name, value] of Object.entries(entry.text)) {
          overrides[name] = parseRule(file, `${key}.text.${name}`, value, fonts, name in text);
        }
      }
      variants.push({
        maxSize: num(file, `${key}.maxSize`, entry.maxSize, 1, 10_000),
        svg: str(file, `${key}.svg`, entry.svg),
        text: overrides,
        source: '',
      });
    });
  } else {
    for (const [name, maxSize] of [
      ['template.small.svg', 200],
      ['template.medium.svg', 480],
    ] as const) {
      if (existsSync(path.join(dir, name))) {
        variants.push({ maxSize, svg: name, text: {}, source: '' });
      }
    }
  }
  variants.sort((a, b) => a.maxSize - b.maxSize);
  variants.push({ maxSize: Number.POSITIVE_INFINITY, svg: 'template.svg', text: {}, source: '' });

  const hash = createHash('sha1').update(raw);
  for (const variant of variants) {
    const svg = readTemplateSvg(dir, variant.svg, size);
    checkTextElements(path.join(id, variant.svg), svg, mergeRules(text, variant.text), fonts);
    variant.source = svg;
    hash.update(svg);
  }

  return {
    id,
    dir,
    name: str(file, 'name', manifest.name),
    description: str(file, 'description', manifest.description, ''),
    version: str(file, 'version', manifest.version),
    author: str(file, 'author', manifest.author, ''),
    license: str(file, 'license', manifest.license, ''),
    size,
    fonts,
    art,
    palette,
    text,
    variants,
    hash: hash.digest('hex').slice(0, 12),
  };
}

export function mergeRules(
  base: Record<string, TextRule>,
  overrides: Record<string, Partial<TextRule>>,
): Record<string, TextRule> {
  const out: Record<string, TextRule> = { ...base };
  for (const [name, rule] of Object.entries(overrides)) {
    out[name] = { ...(base[name] ?? {}), ...rule } as TextRule;
  }
  return out;
}

/** Every <text> needs a font and size, from its manifest rule (by id) or its own attributes. */
function checkTextElements(
  file: string,
  svg: string,
  rules: Record<string, TextRule>,
  fonts: LoadedFont[],
): void {
  const elements = [...svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)].map((match) =>
    readTextElement(match[1] ?? '', match[2] ?? ''),
  );
  const ids = new Set(elements.map((element) => element.attributes.id).filter(Boolean));
  for (const element of elements) {
    const id = element.attributes.id;
    const where = id ? `<text id="${id}">` : '<text>';
    const rule = {
      ...DEFAULT_RULE,
      ...ruleFromAttributes(element.attributes),
      ...(id ? rules[id] : undefined),
    };
    if (!rule.font || (rule.size === undefined && rule.maxSize === undefined)) {
      throw new TemplateError(
        file,
        where,
        'needs a rule in the manifest\'s "text" (matched by id), or font-family and font-size attributes',
      );
    }
    if (!pickFont(fonts, rule.font, rule.weight, rule.style)) {
      throw new TemplateError(
        file,
        where,
        `font "${rule.font}" is not one of the template's fonts`,
      );
    }
    if (rule.above && (!ids.has(rule.above) || rule.above === id)) {
      throw new TemplateError(
        file,
        `text.${id}.above`,
        `"${rule.above}" is not the id of another <text> in this SVG`,
      );
    }
  }
}
