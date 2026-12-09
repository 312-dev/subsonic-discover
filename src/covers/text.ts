/**
 * Text for cover templates: fonts are loaded with opentype.js and every line is drawn as a
 * vector path, so a cover looks the same on every machine and needs no installed fonts
 * (librsvg would otherwise ask fontconfig, and the container has none).
 *
 * Fitting: a rule gives a box width, a number of lines and a size range. The largest size at
 * which the words wrap into that many lines, each no wider than the box, wins. Widths are
 * measured with the font's own advances and kerning.
 */
import { readFileSync } from 'node:fs';

import opentype, { type Font, type PathCommand } from 'opentype.js';

export interface TextRule {
  /** Font family, as declared in the manifest's `fonts`. */
  font: string;
  weight: number;
  style: 'normal' | 'italic';
  /** Fixed size in design units; or give `maxSize` and `minSize` to fit. */
  size?: number;
  maxSize?: number;
  minSize?: number;
  /** Most lines the text may wrap to. */
  maxLines: number;
  /** Box width in design units. Without it the text is never wrapped or shrunk. */
  width?: number;
  /** Line height as a multiple of the size. */
  lineHeight: number;
  /** Extra space after each character, in em (`-0.03` tightens). */
  letterSpacing: number;
  transform: 'none' | 'uppercase' | 'lowercase';
  /**
   * Which baseline the element's `y` sets: the first line's (text grows downwards, the SVG
   * default) or the last line's (text grows upwards, for titles at the bottom of a cover).
   */
  anchor: 'first-baseline' | 'last-baseline';
  /**
   * Id of another text element this one sits on top of: its `y` is ignored and its last
   * baseline goes `gap` units above the other element's first line of capitals. For an
   * eyebrow over a title that may wrap to two lines.
   */
  above?: string;
  gap?: number;
}

export interface LoadedFont {
  family: string;
  weight: number;
  style: 'normal' | 'italic';
  file: string;
  font: Font;
}

/**
 * Parses a font file. The GSUB table (ligatures and other substitutions) is dropped: titles do
 * not need it, and opentype.js throws on some lookup formats common in recent fonts (Bricolage
 * Grotesque's `ccmp`). Kerning lives in GPOS and is kept.
 */
export function loadFont(file: string): Font {
  const data = readFileSync(file);
  const font = opentype.parse(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  );
  delete font.tables.gsub;
  return font;
}

export function pickFont(
  fonts: LoadedFont[],
  family: string,
  weight = 400,
  style: 'normal' | 'italic' = 'normal',
): LoadedFont | undefined {
  const candidates = fonts.filter(
    (entry) =>
      entry.family.toLowerCase() ===
      family
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .toLowerCase(),
  );
  const styled = candidates.filter((entry) => entry.style === style);
  const pool = styled.length > 0 ? styled : candidates;
  return pool.sort((a, b) => Math.abs(a.weight - weight) - Math.abs(b.weight - weight))[0];
}

export function applyTransform(text: string, transform: TextRule['transform']): string {
  return transform === 'uppercase'
    ? text.toUpperCase()
    : transform === 'lowercase'
      ? text.toLowerCase()
      : text;
}

function width(font: Font, text: string, size: number, rule: TextRule): number {
  if (!text) {
    return 0;
  }
  const advance = font.getAdvanceWidth(text, size, {
    kerning: true,
    letterSpacing: rule.letterSpacing,
  });
  // opentype.js adds the spacing after every glyph; the last one does not count.
  return advance - rule.letterSpacing * size;
}

/** Greedy word wrap; null when one word alone is wider than the box. */
function wrap(
  font: Font,
  text: string,
  size: number,
  rule: TextRule,
  box: number,
): string[] | null {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (width(font, candidate, size, rule) <= box) {
      line = candidate;
      continue;
    }
    if (!line || width(font, word, size, rule) > box) {
      return null;
    }
    lines.push(line);
    line = word;
  }
  if (line) {
    lines.push(line);
  }
  return lines;
}

function ellipsize(font: Font, text: string, size: number, rule: TextRule, box: number): string {
  if (width(font, text, size, rule) <= box) {
    return text;
  }
  let cut = text;
  while (cut.length > 0 && width(font, `${cut.trimEnd()}…`, size, rule) > box) {
    cut = cut.slice(0, -1);
  }
  return `${cut.trimEnd()}…`;
}

export interface FittedText {
  size: number;
  lines: string[];
}

/**
 * The size and lines for `text` under `rule`. When nothing in the range fits, the minimum size
 * is used and the last line is cut with an ellipsis, so text never leaves its box.
 */
export function fitText(font: Font, raw: string, rule: TextRule): FittedText {
  const text = applyTransform(raw, rule.transform).trim();
  const box = rule.width;
  if (box === undefined) {
    return { size: rule.size ?? rule.maxSize ?? 16, lines: [text] };
  }
  const max = rule.size ?? rule.maxSize ?? 16;
  const min = rule.size ?? rule.minSize ?? max;
  // Half-unit steps: at a 600-unit design a step is under a pixel even at 1200 px.
  for (let size = max; size >= min; size -= 0.5) {
    const lines = wrap(font, text, size, rule, box);
    if (lines && lines.length <= rule.maxLines) {
      return { size, lines };
    }
  }
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && width(font, candidate, min, rule) > box) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  lines.push(line);
  const kept = lines.slice(0, rule.maxLines);
  const rest = lines.slice(rule.maxLines).join(' ');
  const last = [kept.pop() ?? '', rest].filter(Boolean).join(' ');
  kept.push(ellipsize(font, last, min, rule, box));
  return { size: min, lines: kept.map((entry) => ellipsize(font, entry, min, rule, box)) };
}

/** Height of capital letters as a share of the size, for stacking. */
export function capHeight(font: Font): number {
  const os2 = font.tables.os2 as { sCapHeight?: number } | undefined;
  const units = os2?.sCapHeight || font.ascender * 0.7;
  return units / font.unitsPerEm;
}

/** Baseline of the first line, given the element's `y` and the rule's anchor. */
export function firstBaseline(fitted: FittedText, rule: TextRule, y: number): number {
  const step = fitted.size * rule.lineHeight;
  return rule.anchor === 'last-baseline' ? y - step * (fitted.lines.length - 1) : y;
}

/** Path data for fitted lines, placed at `x`/`y` with the SVG `text-anchor` semantics. */
export function textPaths(
  font: Font,
  fitted: FittedText,
  rule: TextRule,
  x: number,
  y: number,
  anchor: 'start' | 'middle' | 'end',
): string[] {
  const step = fitted.size * rule.lineHeight;
  const first = firstBaseline(fitted, rule, y);
  return fitted.lines.map((line, index) => {
    const lineWidth = width(font, line, fitted.size, rule);
    const left = anchor === 'middle' ? x - lineWidth / 2 : anchor === 'end' ? x - lineWidth : x;
    const path = font.getPath(line, left, first + step * index, fitted.size, {
      kerning: true,
      letterSpacing: rule.letterSpacing,
    });
    return pathData(path.commands);
  });
}

const coordinate = (value: number) => String(Math.round(value * 100) / 100);

/**
 * SVG path data from opentype.js commands. `Path.toPathData` is not used: its rounding turns
 * some coordinates into NaN (it builds strings such as "1.2e-14e+2" for tiny fractions).
 */
export function pathData(commands: PathCommand[]): string {
  return commands
    .map((command) => {
      switch (command.type) {
        case 'M':
        case 'L':
          return `${command.type}${coordinate(command.x)} ${coordinate(command.y)}`;
        case 'Q':
          return `Q${coordinate(command.x1)} ${coordinate(command.y1)} ${coordinate(command.x)} ${coordinate(command.y)}`;
        case 'C':
          return `C${coordinate(command.x1)} ${coordinate(command.y1)} ${coordinate(command.x2)} ${coordinate(command.y2)} ${coordinate(command.x)} ${coordinate(command.y)}`;
        default:
          return 'Z';
      }
    })
    .join('');
}
