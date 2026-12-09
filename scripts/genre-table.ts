/**
 * Writes the shipped genre vocabulary (`genres/default.json`) as a Markdown table into
 * docs/PLAYLISTS.md, between the `genre-table` markers. `npm run docs:genres` runs it; a
 * test fails when the document and the data differ.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { defaultDefinitions, type GenreDefinition } from '../src/discovery/vocabulary.ts';

export const START = '<!-- genre-table:start -->';
export const END = '<!-- genre-table:end -->';

const code = (text: string) => `\`${text.replace(/\|/g, '\\|')}\``;

function notes(definition: GenreDefinition): string {
  const parts: string[] = [];
  if (definition.parent) {
    parts.push(`child of ${definition.parent}`);
  }
  if (definition.except) {
    parts.push(`except ${definition.except.map(code).join(', ')}`);
  }
  for (const claim of definition.claims ?? []) {
    const years = [
      claim.yearBefore !== undefined ? `before ${claim.yearBefore}` : '',
      claim.yearFrom !== undefined ? `from ${claim.yearFrom}` : '',
    ].filter(Boolean);
    const tagged = claim.whenTagged === 'self' ? ` tagged ${definition.name}` : '';
    parts.push(`claims ${claim.from}${tagged} ${years.join(' and ')}`);
  }
  return parts.join('; ');
}

/** The table, from the shipped definitions. */
export function genreTable(definitions: GenreDefinition[] = defaultDefinitions()): string {
  const rows = definitions.map(
    (definition, index) =>
      `| ${index + 1} | ${definition.name} | ${definition.tags.map(code).join(', ')} | ${notes(definition)} |`,
  );
  return ['| # | Genre | Tags | Notes |', '| - | ----- | ---- | ----- |', ...rows].join('\n');
}

export const DOC = path.join(import.meta.dirname, '..', 'docs', 'PLAYLISTS.md');

/** The document with its table section replaced by `table`. */
export function withTable(doc: string, table: string): string {
  const start = doc.indexOf(START);
  const end = doc.indexOf(END);
  if (start < 0 || end < start) {
    throw new Error(`${DOC} has no ${START} ... ${END} section`);
  }
  return `${doc.slice(0, start + START.length)}\n\n${table}\n\n${doc.slice(end)}`;
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
  writeFileSync(DOC, withTable(readFileSync(DOC, 'utf8'), genreTable()));
  process.stdout.write(`wrote the genre table into ${DOC}\n`);
}
