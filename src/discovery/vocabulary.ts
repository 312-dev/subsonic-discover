/**
 * The genre vocabulary: the ordered genre definitions that genre playlists are built from,
 * and the loader that checks and compiles them.
 *
 * The shipped vocabulary is data, `genres/default.json`, written in the same format a user
 * writes in `config.json` (see docs/PLAYLISTS.md). A definition is:
 *
 *   { "name": "Classic Rock", "tags": ["classic rock", "soft rock"], "parent": "Rock",
 *     "claims": [{ "from": "Pop", "whenTagged": "self", "minShare": 0.05, "yearBefore": 1990 }] }
 *
 * - `tags` match MusicBrainz and store genre names, lower case. A plain string matches as a
 *   whole word or phrase ("rock" matches "hard rock" and "rock", not "krautrock"). A string
 *   written `/like this/` is a regular expression, for word stems ("/electro/" matches
 *   "electronica").
 * - `except` lists names the definition does not take, matched the same way, so they fall
 *   through to a later definition ("pop soul" is not R&B, so Pop takes it).
 * - Order is precedence: a genre name belongs to the first definition that matches it.
 * - `parent` makes a definition a child of another. The parent's own name as a tag ("rock")
 *   is too broad to choose between children, so it votes for whichever child the record
 *   leans to, and for the parent only when the record has no child vote.
 * - `claims`: a record the `from` definition would win goes to this one instead when its
 *   year is before `yearBefore` or from `yearFrom` on, and, with `whenTagged: "self"`, when it
 *   is tagged as this definition too: its own vote (from its own tags, not a parent's bare name
 *   siding with it) must be at least `minShare` of the winner's vote.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The share of the winner's vote a `whenTagged: "self"` claim needs by default. Measured on
 * pre-1990 records Pop wins: Michael Jackson's "Human Nature" has 0.02 (one "aor" tag against
 * Pop 151), the soft rock records nearest the line 0.10 (Captain and Tennille) and 0.14 (Andy
 * Gibb), the rest 0.25 or more. docs/PLAYLISTS.md has the table.
 */
export const DEFAULT_MIN_SHARE = 0.05;

/**
 * Records `from` would win that this definition takes instead: those released before
 * `yearBefore`, or in or after `yearFrom`. With `whenTagged: "self"` only records whose own
 * vote for this definition is at least `minShare` of `from`'s vote are taken.
 */
export interface GenreClaim {
  from: string;
  whenTagged?: 'self';
  /** With `whenTagged`: the least share, 0 to 1, of the winner's vote this one needs. */
  minShare?: number;
  yearBefore?: number;
  yearFrom?: number;
}

export interface GenreDefinition {
  name: string;
  tags: string[];
  except?: string[];
  parent?: string;
  claims?: GenreClaim[];
}

/** A definition problem; the message names the definition and what is wrong with it. */
export class VocabularyError extends Error {
  override name = 'VocabularyError';
}

type Matcher = (genre: string) => boolean;

export interface CompiledDefinition extends GenreDefinition {
  matches: Matcher;
  /** The bare tag that names this definition, when it has children ("rock" for Rock). */
  broadTag: string | null;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function matcher(entry: string, where: string): Matcher {
  const text = entry.trim().toLowerCase();
  if (text.length === 0) {
    throw new VocabularyError(`${where}: a tag is empty`);
  }
  if (text.length > 2 && text.startsWith('/') && text.endsWith('/')) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(text.slice(1, -1));
    } catch (error) {
      throw new VocabularyError(
        `${where}: "${entry}" is not a valid pattern (${(error as Error).message})`,
      );
    }
    return (genre) => pattern.test(genre);
  }
  const phrase = new RegExp(`(?<![a-z0-9])${escape(text)}(?![a-z0-9])`);
  return (genre) => phrase.test(genre);
}

function stringList(value: unknown, where: string, key: string, required: boolean): string[] {
  if (value === undefined && !required) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new VocabularyError(`${where}: "${key}" must be a list of strings`);
  }
  if (required && value.length === 0) {
    throw new VocabularyError(`${where}: "${key}" is empty`);
  }
  return value as string[];
}

/** Checks one definition's own fields; references to other definitions are checked later. */
export function parseDefinition(entry: unknown, where: string): GenreDefinition {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new VocabularyError(`${where} must be an object`);
  }
  const record = entry as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  if (!name) {
    throw new VocabularyError(`${where}: "name" is required`);
  }
  const label = `genre definition "${name}"`;
  for (const key of Object.keys(record)) {
    if (!['name', 'tags', 'except', 'parent', 'claims', 'before', 'after'].includes(key)) {
      throw new VocabularyError(`${label}: "${key}" is not a recognised key`);
    }
  }
  const tags = stringList(record.tags, label, 'tags', true);
  const except = stringList(record.except, label, 'except', false);
  for (const tag of [...tags, ...except]) {
    matcher(tag, label);
  }
  if (record.parent !== undefined && typeof record.parent !== 'string') {
    throw new VocabularyError(`${label}: "parent" must be a definition name`);
  }
  let claims: GenreClaim[] | undefined;
  if (record.claims !== undefined) {
    if (!Array.isArray(record.claims)) {
      throw new VocabularyError(`${label}: "claims" must be a list`);
    }
    claims = record.claims.map((claim: unknown) => {
      const c = (claim ?? {}) as Record<string, unknown>;
      if (typeof c.from !== 'string' || !c.from) {
        throw new VocabularyError(`${label}: a claim needs "from", a definition name`);
      }
      if (c.whenTagged !== undefined && c.whenTagged !== 'self') {
        throw new VocabularyError(`${label}: a claim's "whenTagged" must be "self"`);
      }
      if (c.minShare !== undefined) {
        if (typeof c.minShare !== 'number' || c.minShare < 0 || c.minShare > 1) {
          throw new VocabularyError(`${label}: a claim's "minShare" must be from 0 to 1`);
        }
        if (c.whenTagged !== 'self') {
          throw new VocabularyError(`${label}: a claim's "minShare" needs "whenTagged": "self"`);
        }
      }
      for (const key of ['yearBefore', 'yearFrom'] as const) {
        if (c[key] !== undefined && (typeof c[key] !== 'number' || !Number.isInteger(c[key]))) {
          throw new VocabularyError(`${label}: a claim's "${key}" must be a year`);
        }
      }
      if (c.yearBefore === undefined && c.yearFrom === undefined) {
        throw new VocabularyError(`${label}: a claim needs "yearBefore" or "yearFrom"`);
      }
      return {
        from: c.from,
        ...(c.whenTagged === 'self'
          ? {
              whenTagged: 'self' as const,
              minShare: typeof c.minShare === 'number' ? c.minShare : DEFAULT_MIN_SHARE,
            }
          : {}),
        ...(typeof c.yearBefore === 'number' ? { yearBefore: c.yearBefore } : {}),
        ...(typeof c.yearFrom === 'number' ? { yearFrom: c.yearFrom } : {}),
      };
    });
  }
  return {
    name,
    tags,
    ...(except.length > 0 ? { except } : {}),
    ...(typeof record.parent === 'string' ? { parent: record.parent } : {}),
    ...(claims ? { claims } : {}),
  };
}

/** Ordered, checked and compiled genre definitions. */
export class Vocabulary {
  readonly definitions: readonly CompiledDefinition[];
  readonly names: readonly string[];

  constructor(definitions: GenreDefinition[]) {
    const names = new Set<string>();
    for (const definition of definitions) {
      const key = definition.name.toLowerCase();
      if (names.has(key)) {
        throw new VocabularyError(`genre definition "${definition.name}" is defined twice`);
      }
      names.add(key);
    }
    const byName = (name: string) =>
      definitions.find((definition) => definition.name.toLowerCase() === name.toLowerCase());
    for (const definition of definitions) {
      const label = `genre definition "${definition.name}"`;
      if (definition.parent !== undefined) {
        const parent = byName(definition.parent);
        if (!parent || parent === definition) {
          throw new VocabularyError(`${label}: parent "${definition.parent}" is not a definition`);
        }
      }
      for (const claim of definition.claims ?? []) {
        if (!byName(claim.from)) {
          throw new VocabularyError(`${label}: claims from "${claim.from}", not a definition`);
        }
      }
    }
    this.definitions = definitions.map((definition) => {
      const label = `genre definition "${definition.name}"`;
      const include = definition.tags.map((tag) => matcher(tag, label));
      const exclude = (definition.except ?? []).map((tag) => matcher(tag, label));
      const hasChildren = definitions.some(
        (other) => other.parent?.toLowerCase() === definition.name.toLowerCase(),
      );
      return {
        ...definition,
        matches: (genre: string) =>
          include.some((test) => test(genre)) && !exclude.some((test) => test(genre)),
        broadTag: hasChildren ? definition.name.toLowerCase() : null,
      };
    });
    this.names = this.definitions.map((definition) => definition.name);
  }

  /** The first definition that takes a genre name, or null. */
  definitionFor(genre: string | null | undefined): CompiledDefinition | null {
    if (!genre) {
      return null;
    }
    const lowered = genre.trim().toLowerCase();
    return this.definitions.find((definition) => definition.matches(lowered)) ?? null;
  }

  /** A definition by name, case-insensitively. */
  byName(name: string): CompiledDefinition | null {
    const lowered = name.trim().toLowerCase();
    return this.definitions.find((definition) => definition.name.toLowerCase() === lowered) ?? null;
  }
}

/** Reads and checks a list of definitions, as in `genres/default.json`. */
export function parseDefinitions(value: unknown, where: string): GenreDefinition[] {
  if (!Array.isArray(value)) {
    throw new VocabularyError(`${where} must be a list of genre definitions`);
  }
  return value.map((entry, index) => parseDefinition(entry, `${where}[${index}]`));
}

/** The repo's `genres` folder, from `src/discovery` or `dist/discovery`. */
function defaultFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.join(here, '..', '..', 'genres'),
    path.join(here, '..', 'genres'),
  ]) {
    const file = path.join(candidate, 'default.json');
    if (existsSync(file)) {
      return file;
    }
  }
  throw new Error('genres/default.json not found');
}

let shipped: GenreDefinition[] | null = null;

/** The shipped definitions, read once. */
export function defaultDefinitions(): GenreDefinition[] {
  shipped ??= parseDefinitions(
    JSON.parse(readFileSync(defaultFile(), 'utf8')),
    'genres/default.json',
  );
  return shipped;
}

let shippedVocabulary: Vocabulary | null = null;

/** The shipped vocabulary. */
export function defaultVocabulary(): Vocabulary {
  shippedVocabulary ??= new Vocabulary(defaultDefinitions());
  return shippedVocabulary;
}

/**
 * The shipped definitions with a user's on top. An entry named like an existing definition
 * replaces it where it stands; a new one goes last, the lowest precedence. Either moves when
 * it names a place: `"before": "Indie"` or `"after": "Rock"`.
 */
export function mergeDefinitions(
  base: GenreDefinition[],
  user: unknown,
  where: string,
): GenreDefinition[] {
  if (!Array.isArray(user)) {
    throw new VocabularyError(`${where} must be a list of genre definitions`);
  }
  const merged = [...base];
  const find = (name: string) =>
    merged.findIndex((definition) => definition.name.toLowerCase() === name.toLowerCase());
  user.forEach((entry, index) => {
    const definition = parseDefinition(entry, `${where}[${index}]`);
    const record = entry as Record<string, unknown>;
    const label = `genre definition "${definition.name}"`;
    if (record.before !== undefined && record.after !== undefined) {
      throw new VocabularyError(`${label}: give either "before" or "after", not both`);
    }
    const anchor = (record.before ?? record.after) as unknown;
    if (anchor !== undefined && typeof anchor !== 'string') {
      throw new VocabularyError(`${label}: "before" and "after" name a definition`);
    }
    const existing = find(definition.name);
    if (anchor === undefined) {
      if (existing >= 0) {
        merged[existing] = definition;
      } else {
        merged.push(definition);
      }
      return;
    }
    if (existing >= 0) {
      merged.splice(existing, 1);
    }
    const at = find(anchor);
    if (at < 0) {
      throw new VocabularyError(`${label}: "${anchor}" is not a definition`);
    }
    merged.splice(record.before !== undefined ? at : at + 1, 0, definition);
  });
  return merged;
}
