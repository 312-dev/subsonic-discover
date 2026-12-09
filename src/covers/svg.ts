/**
 * Fills a template SVG: colour and art placeholders are substituted, and every `<text>` element
 * is replaced by vector paths drawn from the template's fonts (fitted to its box when the
 * manifest has a rule for the element's id). The result needs no fonts to render.
 */
import {
  capHeight,
  firstBaseline,
  fitText,
  pickFont,
  textPaths,
  type FittedText,
  type LoadedFont,
  type TextRule,
} from './text.ts';

export interface TextValues {
  month: string;
  day: string;
  title: string;
  eyebrow: string;
  name: string;
  genre: string;
  count: string;
  date: string;
  week: string;
  year: string;
}

export interface FillValues {
  text: TextValues;
  colors: { color: string; ink: string; accent: string };
  /** `data:` URIs for `{{art.0}}` to `{{art.3}}`. */
  art: string[];
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

export function parseAttributes(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of source.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(["'])(.*?)\2/gs)) {
    out[match[1] as string] = match[3] as string;
  }
  return out;
}

/** `style="font-size:40px;fill:#fff"` folded into plain attributes (style wins, as in CSS). */
function withStyle(attributes: Record<string, string>): Record<string, string> {
  const out = { ...attributes };
  for (const declaration of (attributes.style ?? '').split(';')) {
    const colon = declaration.indexOf(':');
    if (colon > 0) {
      out[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
    }
  }
  return out;
}

function number(value: string | undefined): number | undefined {
  const parsed = value === undefined ? NaN : parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface TextElement {
  /** The element's own attributes merged with its first `<tspan>`'s position and style. */
  attributes: Record<string, string>;
  /** Text content with tags removed and entities decoded. */
  content: string;
}

/**
 * Reads a `<text>` element as design tools write it: either plain content, or content in
 * `<tspan>` children (Inkscape and Illustrator wrap every line in one). Position and style of
 * the first `<tspan>` apply when the `<text>` lacks them.
 */
export function readTextElement(open: string, inner: string): TextElement {
  let attributes = withStyle(parseAttributes(open));
  const tspan = /<tspan\b([^>]*)>/i.exec(inner);
  if (tspan) {
    const child = withStyle(parseAttributes(tspan[1] ?? ''));
    delete child.id;
    delete child.style;
    attributes = { ...attributes, ...child };
  }
  const content = unescapeXml(
    inner
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  return { attributes, content };
}

/** A rule for an element without one in the manifest: its own font, size and spacing. */
export function ruleFromAttributes(attributes: Record<string, string>): Partial<TextRule> {
  const size = number(attributes['font-size']);
  const spacing = number(attributes['letter-spacing']);
  const family = (attributes['font-family'] ?? '')
    .split(',')[0]
    ?.trim()
    .replace(/^['"]|['"]$/g, '');
  const transform = attributes['text-transform'];
  return {
    ...(family ? { font: family } : {}),
    ...(attributes['font-weight'] ? { weight: number(attributes['font-weight']) ?? 400 } : {}),
    ...(attributes['font-style'] === 'italic' ? { style: 'italic' as const } : {}),
    ...(size ? { size } : {}),
    ...(spacing !== undefined && size ? { letterSpacing: spacing / size } : {}),
    ...(transform === 'uppercase' || transform === 'lowercase' ? { transform } : {}),
  };
}

const PRESENTATION = [
  'id',
  'fill',
  'fill-opacity',
  'opacity',
  'transform',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'filter',
  'clip-path',
  'mask',
  'style',
];

export const DEFAULT_RULE: TextRule = {
  font: '',
  weight: 400,
  style: 'normal',
  maxLines: 1,
  lineHeight: 1.1,
  letterSpacing: 0,
  transform: 'none',
  anchor: 'first-baseline',
};

function substituteText(content: string, text: TextValues): string {
  return content.replace(/\{\{\s*([a-z.0-9]+)\s*\}\}/g, (_, name: string) =>
    name in text ? text[name as keyof TextValues] : '',
  );
}

interface Layout {
  open: string;
  rule: TextRule;
  font: LoadedFont['font'];
  fitted: FittedText;
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
}

/** Font, size and lines for one `<text>`; null when its text is empty. */
function layoutText(
  open: string,
  inner: string,
  values: FillValues,
  rules: Record<string, TextRule>,
  fonts: LoadedFont[],
): Layout | null {
  const element = readTextElement(open, inner);
  const id = element.attributes.id;
  const own = ruleFromAttributes(element.attributes);
  const rule: TextRule = { ...DEFAULT_RULE, ...own, ...(id ? rules[id] : undefined) } as TextRule;
  const content = substituteText(element.content, values.text).trim();
  if (!content) {
    return null;
  }
  const loaded = pickFont(fonts, rule.font, rule.weight, rule.style);
  if (!loaded) {
    // Checked when the template loads; a missing font here means a broken manifest.
    throw new Error(`no font for <text${id ? ` id="${id}"` : ''}>`);
  }
  const anchor = element.attributes['text-anchor'];
  return {
    open,
    rule,
    font: loaded.font,
    fitted: fitText(loaded.font, content, rule),
    x: number(element.attributes.x) ?? 0,
    y: number(element.attributes.y) ?? 0,
    anchor: anchor === 'middle' || anchor === 'end' ? anchor : 'start',
  };
}

/** A laid-out `<text>` as a `<g>` of paths, keeping the element's presentation attributes. */
function drawText(layout: Layout): string {
  const paths = textPaths(
    layout.font,
    layout.fitted,
    layout.rule,
    layout.x,
    layout.y,
    layout.anchor,
  );
  const kept = parseAttributes(layout.open);
  const attributes = PRESENTATION.filter((name) => kept[name] !== undefined)
    .map((name) => ` ${name}="${kept[name]}"`)
    .join('');
  const fill = withStyle(kept).fill === undefined ? ' fill="#000"' : '';
  return `<g${attributes}${fill}>${paths.map((d) => `<path d="${d}"/>`).join('')}</g>`;
}

/**
 * Moves elements with an `above` rule onto the element they stack on: their last baseline
 * goes `gap` units above the top of that element's first line of capitals.
 */
function stack(layouts: Map<string, Layout>, all: Array<Layout | null>): void {
  for (const layout of all) {
    const target = layout?.rule.above ? layouts.get(layout.rule.above) : undefined;
    if (!layout || !target) {
      continue;
    }
    const top =
      firstBaseline(target.fitted, target.rule, target.y) -
      capHeight(target.font) * target.fitted.size;
    const step = layout.fitted.size * layout.rule.lineHeight;
    const last = top - (layout.rule.gap ?? 0);
    layout.y =
      layout.rule.anchor === 'last-baseline'
        ? last
        : last - step * (layout.fitted.lines.length - 1);
  }
}

/**
 * The filled SVG, sized to `pixels` square. Colours are trusted to be validated hex values and
 * art to be `data:` URIs; text values are free text and only ever become paths or escaped XML.
 */
export function fillSvg(
  svg: string,
  values: FillValues,
  rules: Record<string, TextRule>,
  fonts: LoadedFont[],
  pixels: number,
): string {
  let out = svg.replace(
    /\{\{\s*(color|ink|accent)\s*\}\}/g,
    (_, name: 'color' | 'ink' | 'accent') => values.colors[name],
  );
  out = out.replace(/\{\{\s*art\.([0-3])\s*\}\}/g, (_, index: string) => {
    const art = values.art[Number(index)] ?? values.art[0];
    return art ?? 'data:image/png;base64,';
  });
  const pattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  const all = [...out.matchAll(pattern)].map((match) =>
    layoutText(match[1] ?? '', match[2] ?? '', values, rules, fonts),
  );
  const byId = new Map<string, Layout>();
  for (const layout of all) {
    const id = layout ? parseAttributes(layout.open).id : undefined;
    if (layout && id) {
      byId.set(id, layout);
    }
  }
  stack(byId, all);
  let index = 0;
  out = out.replace(pattern, () => {
    const layout = all[index];
    index += 1;
    return layout ? drawText(layout) : '';
  });
  // Text placeholders left outside <text> (in <title> or <desc>, say) are escaped.
  out = out.replace(/\{\{\s*([a-z]+)\s*\}\}/g, (_, name: string) =>
    escapeXml(values.text[name as keyof TextValues] ?? ''),
  );
  return out.replace(/<svg\b([^>]*)>/i, (_, attributes: string) => {
    const rest = attributes.replace(/\s(width|height)\s*=\s*(["']).*?\2/g, '');
    return `<svg${rest} width="${pixels}" height="${pixels}">`;
  });
}
